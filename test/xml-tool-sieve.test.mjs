import test from 'node:test'
import assert from 'node:assert/strict'
import { createXmlToolSieve } from '../src/lib/xml-tool-sieve.mjs'
import { parseXmlToolReply, toVeniceRequest } from '../src/lib/emulate.mjs'
import { openaiChunks } from '../src/lib/server.mjs'

const schemas = new Map([
  ['read', { type: 'object', required: ['path'], properties: { path: { type: 'string' } }, additionalProperties: false }],
  ['echo', { type: 'object', required: ['value'], properties: { value: { type: 'string' } } }],
])

const sse = events => new ReadableStream({
  start(controller) {
    controller.enqueue(new TextEncoder().encode(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')))
    controller.close()
  },
})
const classicBody = text => new Response(JSON.stringify({ kind: 'content', content: text }) + '\n').body

function run(chunks) {
  const sieve = createXmlToolSieve()
  const out = []
  const calls = []
  for (const chunk of chunks) {
    const part = sieve.feed(chunk)
    out.push(part.text)
    calls.push(...part.calls)
  }
  const tail = sieve.result()
  out.push(tail.text)
  calls.push(...tail.calls)
  return { text: out.join(''), calls, sieve }
}

test('split opening tag and body across chunks dispatches only after close', () => {
  const out = run(['\n', '<tool_', 'call name="read">{"path":"a', '.txt"}', '</tool_', 'call> after'])
  assert.equal(out.text, '\n after')
  assert.deepEqual(out.calls, [{ name: 'read', arguments: { path: 'a.txt' } }])
  assert.equal(out.sieve.truncated, false)
})

test('safe text before a tag is emitted immediately', () => {
  const sieve = createXmlToolSieve({ schemas })
  assert.deepEqual(sieve.feed('\n').text, '\n')
  sieve.feed('<tool_call name="read">{"path":"x"}</tool_call>')
  assert.deepEqual(sieve.result().calls, [{ name: 'read', arguments: { path: 'x' } }])
})

test('malformed and truncated calls never dispatch', () => {
  const malformed = run(['<tool_call name="read">{"path":} </tool_call>'])
  assert.deepEqual(malformed.calls, [])
  assert.equal(malformed.sieve.dropped.length, 1)
  const truncated = run(['\n<tool_call name="read">{"path":"x"'])
  assert.deepEqual(truncated.calls, [])
  assert.equal(truncated.sieve.truncated, true)
})

test('unknown tool and schema mismatch are rejected by the canonical gate', () => {
  const unknown = parseXmlToolReply('<tool_call name="nope">{}</tool_call>', schemas)
  assert.equal(unknown.tool_calls, null)
  assert.match(unknown.problems[0], /no tool named/)
  const mismatch = parseXmlToolReply('<tool_call name="read">{"path":3}</tool_call>', schemas)
  assert.equal(mismatch.tool_calls, null)
  assert.match(mismatch.problems[0], /must match type/)
})

test('multiple complete calls are preserved', () => {
  const out = run(['<tool_call name="read">{"path":"a"}</tool_call>', '<tool_call name="echo">{"value":"b"}</tool_call>'])
  assert.deepEqual(out.calls.map(call => call.name), ['read', 'echo'])
})

test('every split point in a valid call remains terminal-only and deterministic', () => {
  const source = '<tool_call name="read">{"path":"split"}</tool_call>'
  for (let split = 1; split < source.length; split++) {
    const out = run([source.slice(0, split), source.slice(split)])
    assert.deepEqual(out.calls.map(call => call.name), ['read'], `split=${split}`)
    assert.equal(out.sieve.truncated, false, `split=${split}`)
  }
})

test('oversized input fails closed before retaining the chunk', () => {
  const out = run(['x'.repeat(256 * 1024 + 1)])
  assert.deepEqual(out.calls, [])
  assert.equal(out.sieve.truncated, true)
  assert.equal(out.sieve.malformed, true)
})

test('parseXmlToolReply creates OpenAI calls after validation', () => {
  const result = parseXmlToolReply('\n<tool_call name="read">{"path":"x"}</tool_call>', schemas)
  assert.equal(result.content, '')
  assert.equal(result.tool_calls[0].function.name, 'read')
  assert.equal(result.tool_calls[0].function.arguments, '{"path":"x"}')
})

test('inline ordinary prose never dispatches even at a line boundary', () => {
  const result = parseXmlToolReply('normal prose\n<tool_call name="read">{"path":"x"}</tool_call>', schemas)
  assert.equal(result.tool_calls, null)
  assert.equal(result.sawEnvelope, false)
})

test('fenced, inline, quoted, CDATA and ordinary prose never dispatch', () => {
  const call = '<tool_call name="read">{"path":"x"}</tool_call>'
  for (const text of [
    'say ' + call,
    '`' + call + '`',
    '```xml\n' + call + '\n```',
    'quoted:\n"' + call + '"',
    'quoted with "open \\"quote\\"\n' + call,
    '<![CDATA[\n' + call + '\n]]>',
  ]) {
    const result = parseXmlToolReply(text, schemas)
    assert.equal(result.tool_calls, null, text)
    assert.equal(result.sawEnvelope, false, text)
  }
})

test('escaped arguments do not suppress an adjacent valid call', () => {
  const text = '\n<tool_call name="echo">{"value":"a\\\"b"}</tool_call>\n' +
    '<tool_call name="read">{"path":"x"}</tool_call>'
  const result = parseXmlToolReply(text, schemas)
  assert.deepEqual(result.tool_calls?.map(call => call.function.name), ['echo', 'read'])
})

test('malformed line-start tags are broken and never leaked or dispatched', () => {
  const result = parseXmlToolReply('\n<tool_call bad="x">{"path":"x"}</tool_call>', schemas)
  assert.equal(result.tool_calls, null)
  assert.equal(result.brokenEnvelope, true)
  assert.equal(result.content, '')
})

test('classic XML stops upstream after a validated closing tag', async () => {
  const body = { model: 'deepseek-v4-1-flash-1214', messages: [{ role: 'user', content: 'read' }],
    tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }] }
  const encoder = new TextEncoder()
  let cancelled = false
  const upstream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(JSON.stringify({ kind: 'content', content: '\n<tool_call name="read">{"path":"x"}</tool_call>\n' }) + '\n'))
    },
    cancel() { cancelled = true },
  })
  const mapping = { ...toVeniceRequest(body, { format: 'xml' }), classic: true, toolFormat: 'xml' }
  const chunks = []
  for await (const chunk of openaiChunks(body, mapping, upstream, undefined, { log() {}, warn() {} })) chunks.push(chunk)
  assert.equal(cancelled, true)
  assert.deepEqual(chunks.flatMap(chunk => chunk.choices[0].delta.tool_calls ?? []).map(call => call.function.name), ['read'])
})

test('XML plain final and classic gate work through openaiChunks', async () => {
  const body = { model: 'deepseek-v4-1-flash-1214', messages: [{ role: 'user', content: 'answer' }],
    tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }] }
  const mapping = { ...toVeniceRequest(body, { format: 'xml' }), classic: true, toolFormat: 'xml' }
  const raw = new Response(JSON.stringify({ kind: 'content', content: 'plain final' }) + '\n').body
  const chunks = []
  for await (const chunk of openaiChunks(body, mapping, raw, undefined, { log() {}, warn() {} })) chunks.push(chunk)
  assert.equal(chunks.at(-1).choices[0].finish_reason, 'stop')
  assert.equal(chunks.map(chunk => chunk.choices[0].delta.content ?? '').join(''), 'plain final')
})

test('agent route keeps JSON parsing when the reply contains XML-looking text', async () => {
  const body = { model: 'deepseek-v4-1-flash-1214', messages: [{ role: 'user', content: 'read' }],
    tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }] }
  const mapping = { ...toVeniceRequest(body, { format: 'json' }), classic: false, toolFormat: 'json' }
  let retries = 0
  const chunks = []
  for await (const chunk of openaiChunks(body, mapping, sse([
    { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
    { type: 'response.output_text.delta', output_index: 0, delta: '<tool_call name="read">{"path":"x"}</tool_call>' },
    { type: 'response.completed' },
  ]), undefined, { log() {}, warn() {} }, {
    chat: async request => {
      retries++
      assert.doesNotMatch(request.messages.at(-1).content[0].text, /<tool_call/)
      return { ok: true, body: new Response('data: ' + JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'message' } }) + '\n\n' +
        'data: ' + JSON.stringify({ type: 'response.output_text.delta', output_index: 0, delta: JSON.stringify({ content: '', status: 'continue', tool_calls: [{ name: 'read', arguments: { path: 'x' } }] }) }) + '\n\n' +
        'data: ' + JSON.stringify({ type: 'response.completed' }) + '\n\n').body }
    },
  })) chunks.push(chunk)
  assert.equal(retries, 1)
  assert.equal(chunks.flatMap(chunk => chunk.choices[0].delta.tool_calls ?? []).length, 1)
})

test('classic XML recovery keeps the XML reminder contract', async () => {
  const body = { model: 'deepseek-v4-1-flash-1214', messages: [{ role: 'user', content: 'read' }],
    tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }] }
  const mapping = { ...toVeniceRequest(body, { format: 'xml' }), classic: true, toolFormat: 'xml' }
  let prompt = ''
  const chunks = []
  for await (const chunk of openaiChunks(body, mapping, classicBody('\n<tool_call bad="x">{"path":"x"}</tool_call>'), undefined, { log() {}, warn() {} }, {
    chat: async request => {
      prompt = request.prompt?.at(-1)?.content ?? request.messages?.at(-1)?.content?.[0]?.text ?? ''
      return { ok: true, body: classicBody('\n<tool_call name="read">{"path":"recovered"}</tool_call>') }
    },
  })) chunks.push(chunk)
  assert.match(prompt, /XML tool format/)
  assert.equal(chunks.flatMap(chunk => chunk.choices[0].delta.tool_calls ?? []).length, 1)
})

test('XML mode remains JSON for compact run_code runner', () => {
  const body = { model: 'deepseek-v4-1-flash-1214', messages: [{ role: 'user', content: 'run' }],
    tools: [{ type: 'function', function: { name: 'run_code', parameters: { type: 'object', properties: { code: { type: 'string' }, description: { type: 'string' } }, required: ['code', 'description'] } } }] }
  const mapping = toVeniceRequest(body, { format: 'xml' })
  assert.equal(mapping.toolFormat, 'json')
  assert.match(mapping.request.systemPrompt.instructions, /Reply only with one JSON object/)
})
