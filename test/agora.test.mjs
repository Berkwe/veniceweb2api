import test from 'node:test'
import assert from 'node:assert/strict'
import { toVeniceRequest, inspectCalls, parseToolReply } from '../src/lib/emulate.mjs'
import { openaiChunks } from '../src/lib/server.mjs'

const model = 'deepseek-v4-1-flash-1214'
const schema = {
  type: 'object', required: ['code', 'description'],
  properties: { code: { type: 'string' }, description: { type: 'string' } },
}
const tools = [{ type: 'function', function: { name: 'run_code', parameters: schema } }]
const body = { model, tools, messages: [{ role: 'user', content: 'Check the result' }] }
const pair = (i) => [
  { role: 'assistant', content: '', tool_calls: [{ id: 'call-' + i, type: 'function', function: {
    name: 'run_code', arguments: JSON.stringify({ description: 'read ' + i, code: 'return ' + i }),
  } }] },
  { role: 'tool', tool_call_id: 'call-' + i, content: 'start' + i + '.'.repeat(4000) + 'end' + i },
]

test('Harness checkpoint requests keep history but disable tool emulation for one turn', () => {
  const text = 'You are performing a CONTEXT CHECKPOINT COMPACTION.\n- Output only the checkpoint text: do not call any tool.'
  const messages = [...body.messages, ...Array.from({ length: 10 }, (_, i) => pair(i)).flat(),
    { role: 'user', content: [{ type: 'text', text }] }]
  const mapping = toVeniceRequest({ ...body, messages })
  assert.equal(mapping.emulatedTools, false)
  assert.equal(mapping.toolNames.size, 0)
  assert.equal(mapping.toolSchemas.size, 0)
  assert.ok(mapping.shortenedResults > 0)
  assert.equal(mapping.request.messages.at(-1).content[0].text, text)
  assert.equal(toVeniceRequest({ ...body, messages: [...messages, ...body.messages] }).emulatedTools, true)
})

test('long run_code history keeps instructions, user turns, recent results and unmatched calls', () => {
  const messages = [
    { role: 'system', content: 'original policy' }, ...body.messages,
    ...Array.from({ length: 90 }, (_, i) => pair(i)).flat(),
    { role: 'developer', content: 'more instructions' },
    { role: 'user', content: 'new user request' },
    ...pair(90), ...pair(91), ...pair(92), ...pair(93), ...pair(94),
  ]
  messages[2].tool_calls[0].id = 'different-id'
  messages[4].tool_calls.push({ ...messages[4].tool_calls[0], id: 'parallel' })
  messages[6].content = 'retain assistant notes'
  const original = structuredClone(messages)
  const { request, shortenedResults } = toVeniceRequest({ ...body, messages })
  const text = JSON.stringify(request)
  assert.ok(shortenedResults > 70)
  assert.ok(text.length < JSON.stringify(messages).length / 3)
  for (const value of ['original policy', 'more instructions', 'Check the result', 'new user request',
    'different-id', 'parallel', 'retain assistant notes', 'older results omitted', 'start3', 'end3']) {
    assert.ok(text.includes(value), value)
  }
  for (const i of [0, 1, 2, 91, 92, 93, 94]) assert.ok(text.includes(pair(i)[1].content))
  assert.deepEqual(original, messages)
  assert.equal(toVeniceRequest({ ...body, messages, tool_choice: 'none' }).shortenedResults, 0)
})

test('run_code description repair never supplies code or bypasses description restrictions', () => {
  for (const [args, description, accepted] of [
    [{ code: 'return 1' }, { type: 'string' }, true],
    [{ code: 'return 1' }, { type: 'string', enum: ['only'] }, false],
    [{ code: ' ' }, { type: 'string' }, false],
    [{ description: 'do work' }, { type: 'string' }, false],
  ]) {
    const message = parseToolReply(JSON.stringify({ tool_calls: [{ name: 'run_code', arguments: args }] }))
    inspectCalls(message, new Map([['run_code', { ...schema, properties: { ...schema.properties, description } }]]))
    assert.equal(!!message.tool_calls, accepted)
    if (accepted) {
      const fixed = JSON.parse(message.tool_calls[0].function.arguments)
      assert.equal(fixed.code, args.code)
      assert.match(fixed.description, /unavailable/)
    }
  }
})

const stream = (events) => new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('')).body
const reply = (value) => [
  { type: 'response.output_text.delta', delta: JSON.stringify(value) }, { type: 'response.completed' },
]
const trace = { log() {}, warn() {} }
const good = { tool_calls: [{ name: 'run_code', description: 'check', code: 'return 1' }] }

for (const mode of ['off', 'adaptive', 'high']) {
  test('native run_code recovery dispatches exactly one complete call in ' + mode, async () => {
    const input = { ...body, reasoning_effort: mode }
    const mapping = toVeniceRequest(input)
    const events = [1, 1, 2, 3].map(item_id => ({
      type: 'veniceai:tool_call_generation.in_progress', item_id,
      detected_tools: [{ name: 'run_code', type: 'Unrecognized' }],
    }))
    let attempts = 0
    const chunks = await Array.fromAsync(openaiChunks(input, mapping, stream([...events, ...reply(good)]), undefined, trace, {
      chat: async request => {
        attempts++
        assert.equal(request.reasoningMode, 'disabled')
        return { ok: true, body: stream(reply(good)) }
      },
    }))
    assert.equal(attempts, 1)
    const calls = chunks.flatMap(c => c.choices[0].delta.tool_calls ?? [])
    assert.equal(calls.length, 1)
    assert.deepEqual(JSON.parse(calls[0].function.arguments), { description: 'check', code: 'return 1' })
  })
}

test('explicit done skips speculation only for automatic tool choice', async () => {
  for (const tool_choice of ['auto', 'required']) {
    let attempts = 0
    const input = { ...body, tool_choice }
    const events = reply({ status: 'done', content: 'answer', tool_calls: [] })
    const chunks = await Array.fromAsync(openaiChunks(input, toVeniceRequest(input), stream(events), undefined, trace, {
      chat: async () => { attempts++; return { ok: true, body: stream(reply(good)) } },
    }))
    assert.equal(attempts, tool_choice === 'auto' ? 0 : 1)
    assert.equal(chunks.at(-1).choices[0].finish_reason, tool_choice === 'auto' ? 'stop' : 'tool_calls')
  }
})

test('zero budget restores the full result history and keeps optional controls', t => {
  const old = process.env.VENICE_WEB_TOOL_CHARS
  t.after(() => {
    if (old === undefined) delete process.env.VENICE_WEB_TOOL_CHARS
    else process.env.VENICE_WEB_TOOL_CHARS = old
  })
  const input = structuredClone(body)
  input.tools[0].function.parameters.properties.timeoutMs = { type: 'number' }
  input.messages.push(...Array.from({ length: 12 }, (_, i) => pair(i)).flat())
  input.messages[1].tool_calls[0].function.arguments = JSON.stringify({ code: 'return 1', description: 'check', timeoutMs: 12345 })
  process.env.VENICE_WEB_TOOL_CHARS = '4096'
  const compact = toVeniceRequest(input)
  assert.ok(compact.shortenedResults > 0)
  assert.match(JSON.stringify(compact.request.messages), /12345/)
  process.env.VENICE_WEB_TOOL_CHARS = '0'
  const full = toVeniceRequest(input)
  assert.equal(full.shortenedResults, 0)
  assert.ok(JSON.stringify(full.request.messages).includes(pair(2)[1].content))
})

test('a real tool result still reaches the judge and valid tool calls count toward usage', async () => {
  const input = { ...body, messages: [...body.messages, ...pair(1)] }
  const mapping = toVeniceRequest(input)
  let checks = 0
  const chunks = await Array.fromAsync(openaiChunks(input, mapping, stream(reply({
    status: 'done', content: 'The answer is 1.', tool_calls: [],
  })), undefined, trace, {
    judge: async () => { checks++; return { verdict: 'finished' } },
  }))
  if (process.env.VENICE_WEB_JUDGE !== '0') assert.equal(checks, 1)
  assert.equal(chunks.at(-1).choices[0].finish_reason, 'stop')
  const calls = await Array.fromAsync(openaiChunks(input, mapping, stream(reply(good)), undefined, trace))
  assert.ok(calls.at(-1).usage.completion_tokens > 0)
})

test('empty extra call is reported without replaying or losing the complete call', async () => {
  const logs = []
  const events = reply({ tool_calls: [...good.tool_calls, { name: 'run_code', arguments: {} }] })
  let attempts = 0
  const chunks = await Array.fromAsync(openaiChunks(body, toVeniceRequest(body), stream(events), undefined,
    { ...trace, log: line => logs.push(line) }, { chat: async () => { attempts++; throw Error('unexpected retry') } }))
  assert.equal(attempts, 0)
  assert.equal(chunks.flatMap(c => c.choices[0].delta.tool_calls ?? []).length, 1)
  assert.ok(logs.some(line => line.includes('missing required argument') && line.includes('valid_calls=1')))
})
