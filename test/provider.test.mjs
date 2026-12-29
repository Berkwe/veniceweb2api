import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer as http } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import path from 'node:path'

const dir = mkdtempSync(path.join(tmpdir(), 'provider-test-'))
// Injected transport tests pin the historical per-model route selection.
delete process.env.VENICE_WEB_CHAT_ROUTE
process.env.VENICE_WEB_SMART_ROUTE = '0'
test.after(() => rmSync(dir, { force: true, recursive: true }))
process.env.VENICE_WEB_CONFIG_DIR = dir
process.env.VENICE_WEB_DIAGNOSTICS = '1'
process.env.VENICE_WEB_STREAM_IDLE_MS = '60'
const { createServer } = await import('../src/lib/server.mjs')
const { connectWithRetry, INFERENCE_PATH, SignInError } = await import('../src/lib/venice.mjs')
const { CLASSIC_PATH } = await import('../src/lib/classic.mjs')
const { DEFAULT_MODEL } = await import('../src/lib/models.mjs')
const flash = 'deepseek-v4-1-flash-1214'
const event = obj => 'data: ' + JSON.stringify(obj) + '\n\n'
const line = obj => JSON.stringify(obj) + '\n'
const answer = content => line({ kind: 'content', content })
const messages = [{ role: 'user', content: 'private-input' }]
async function client(t, chat, extra = {}) {
  const server = http(createServer({ chat, ...extra }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  return (opts = {}) => fetch('http://127.0.0.1:' + server.address().port + '/v1/chat/completions', {
    method: 'POST', body: JSON.stringify({ model: flash, stream: false, messages, ...opts }),
  })
}

test('DNS retry is bounded, cancellable and never replays a reset', async () => {
  let n = 0
  const dns = () => { n++; throw Object.assign(new Error('dns'), { curlCode: 6 }) }
  await assert.rejects(connectWithRetry(dns, undefined, async () => {}), /dns/)
  assert.equal(n, 3)
  const controller = new AbortController()
  await assert.rejects(connectWithRetry(dns, controller.signal, () => controller.abort()), /abort/i)
  assert.equal(n, 4)
  let retries = 0
  await assert.rejects(connectWithRetry(() => { throw new Error('reset') }, undefined, () => retries++), /reset/)
  assert.equal(retries, 0)
  assert.equal(await connectWithRetry(() => ++n === 5 ? Promise.reject({ cause: { code: 'EAI_AGAIN' } }) : 'ok', undefined, async () => {}), 'ok')
})

test('1214 uses classic, merges adjacent turns and streams UTF-8 with one DONE', async t => {
  const post = await client(t, (body, route) => {
    assert.equal(route, CLASSIC_PATH)
    assert.equal(body.modelId, flash)
    assert.equal(body.prompt[0].content, 'private-input\n\nprivate-input')
    assert.equal(body.maxResponseTokens, 90)
    const bytes = Buffer.from(line({ kind: 'meta', servingModelId: flash }) + answer('private-\u00e7-output'))
    return new Response(new ReadableStream({ start(c) { for (const b of bytes) c.enqueue(Uint8Array.of(b)); c.close() } }))
  })
  const r = await post({ stream: true, messages: [...messages, ...messages], max_tokens: 90 })
  const raw = await r.text()
  assert.match(raw, /private-\u00e7-output/)
  assert.equal(raw.split('[DONE]').length, 2)
  const records = readFileSync(path.join(dir, 'requests.jsonl'), 'utf8')
  assert.doesNotMatch(records, /private-input|private-\u00e7-output/)
  assert.ok(records.includes(r.headers.get('x-request-id')))
})

test('1214 protects numeric carets across a fragmented classic tool reply without rewriting a literal marker', async t => {
  const targets = ['[^0]+ ^44[a-z] [^x]', '＾2 [^0-9] ^2026-[a-z]']
  for (const source of targets) {
    const marker = source.includes('＾') ? '__VW_CARET__' : '＾'
    const post = await client(t, (payload, route) => {
      assert.equal(route, CLASSIC_PATH)
      const encoded = source.replace(/\^(?=\d)/g, marker)
      assert.ok(payload.prompt.some(part => part.content.includes(encoded)))
      assert.ok(payload.systemPrompt.includes(marker))
      const json = JSON.stringify({ status: 'continue', tool_calls: [{ name: 'save_text', arguments: { text: encoded } }] })
      return new Response([...json].map(answer).join(''))
    })
    const tools = [{ type: 'function', function: { name: 'save_text',
      parameters: { type: 'object', required: ['text'], properties: { text: { type: 'string' } } } } }]
    const r = await post({ tools, messages: [{ role: 'user', content: source }] })
    const out = await r.json()
    assert.equal(r.status, 200)
    assert.equal(JSON.parse(out.choices[0].message.tool_calls[0].function.arguments).text, source)
  }
})

test('plain text and agent requests never substitute numeric carets', async t => {
  const source = '＾5 [^0] ^42[ab]'
  const post = await client(t, (payload, route) => {
    if (route === CLASSIC_PATH) {
      assert.equal(payload.prompt[0].content, source)
      return new Response(answer(source))
    }
    assert.equal(payload.messages[0].content[0].text, source)
    return new Response(event({ type: 'response.output_text.delta', delta: source }) + event({ type: 'response.completed' }))
  })
  for (const model of [flash, DEFAULT_MODEL]) {
    const r = await post({ model, messages: [{ role: 'user', content: source }] })
    assert.equal((await r.json()).choices[0].message.content, source)
  }
})

test('compaction and rewritten caret diagnostics expose counts only', async t => {
  const frames = event({ type: 'response.output_item.done', item: { type: 'veniceai:compaction',
    original_token_count: 1234, summary: 'hidden summary' } }) +
    event({ type: 'response.output_text.delta', delta: 'answer' }) + event({ type: 'response.completed' })
  const replies = [frames, answer('abc ^1^') + answer('[a-z]'), answer('^4[0-9]')]
  const post = await client(t, () => new Response(replies.shift()))
  async function probe(model, content) {
    const res = await post({ model })
    assert.equal((await res.json()).choices[0].message.content, content)
    const records = readFileSync(path.join(dir, 'requests.jsonl'), 'utf8')
    assert.doesNotMatch(records, /hidden summary|abc \^1/)
    return records.trim().split('\n').map(JSON.parse).find(r => r.requestId === res.headers.get('x-request-id'))
  }
  const compaction = await probe(DEFAULT_MODEL, 'answer')
  assert.equal(compaction.compactions, 1)
  assert.equal(compaction.compactedTokens, 1234)
  assert.equal(compaction.summaryChars, 14)
  assert.equal((await probe(flash, 'abc ^1^[a-z]')).caretRewrite, true)
  assert.equal((await probe(flash, '^4[0-9]')).caretRewrite, undefined)
})

test('upstream stream_over_activity_timeout returns 504 without a successful ending', async t => {
  const post = await client(t, () => new Response(line({ kind: 'error', code: 'stream_over_activity_timeout', error: 'expired' })))
  for (const stream of [false, true]) {
    const res = await post({ stream })
    assert.equal(res.status, 504)
    assert.equal((await res.json()).error.type, 'timeout_error')
  }
})

test('classic errors, wrong model and broken JSON never finish successfully', async t => {
  const replies = [line({ kind: 'meta', servingModelId: 'wrong' }) + answer('wrong'), answer('partial') + '{"kind":', '']
  const post = await client(t, () => new Response(replies.shift()))
  for (let i = 0; i < 3; i++) assert.equal((await post()).status, 502)
})

test('rate limits before and after the first chunk use the correct protocol', async t => {
  const error = event({ type: 'error', message: 'Upstream error (429)' })
  const replies = [
    new Response('', { status: 429, headers: { 'Retry-After': '8' } }),
    new Response(error), new Response(error),
    new Response(event({ type: 'response.output_text.delta', delta: 'partial' }) + error),
  ]
  const post = await client(t, (_, route) => { assert.equal(route, INFERENCE_PATH); return replies.shift() })
  for (const stream of [true, false, true]) {
    const r = await post({ model: DEFAULT_MODEL, stream })
    assert.equal(r.status, 429)
    if (replies.length === 3) assert.equal(r.headers.get('retry-after'), '8')
    assert.equal((await r.json()).error.type, 'rate_limit_error')
  }
  const r = await post({ model: DEFAULT_MODEL, stream: true })
  assert.equal(r.status, 200)
  const data = await r.text()
  assert.match(data, /rate_limit_error/)
  assert.doesNotMatch(data, /DONE/)
})

test('idle upstream is cancelled and returns 504', async t => {
  let cancelled = false
  const post = await client(t, () => new Response(new ReadableStream({ cancel() { cancelled = true } })))
  assert.equal((await post()).status, 504)
  assert.equal(cancelled, true)
})

test('keepalive covers slow upstream headers and a late rate limit does not become a success', { timeout: 4000 }, async t => {
  const waiting = Promise.withResolvers()
  const post = await client(t, () => waiting.promise, { heartbeatMs: 15 })
  const response = await post({ stream: true })
  const reader = response.body.getReader()
  const first = await reader.read()
  assert.match(Buffer.from(first.value).toString(), /: keepalive/)
  waiting.resolve(new Response('', { status: 429, headers: { 'retry-after': '8' } }))
  let data = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    data += Buffer.from(value).toString()
  }
  assert.match(data, /"status":429/)
  assert.match(data, /"retry_after":"8"/)
  assert.doesNotMatch(data, /DONE/)
  const record = readFileSync(path.join(dir, 'requests.jsonl'), 'utf8').trim().split('\n')
    .map(row => JSON.parse(row)).find(row => row.requestId === response.headers.get('x-request-id'))
  assert.equal(record.status, 429)
})

test('a rate limit during tool recovery forwards Retry-After and stops the loop', async t => {
  let attempts = 0
  const post = await client(t, () => ++attempts === 1
    ? new Response(answer(''))
    : new Response('', { status: 429, headers: { 'retry-after': '17' } }))
  const response = await post({ tools: [{ type: 'function', function: { name: 'lookup' } }] })
  assert.equal(response.status, 429)
  assert.equal(response.headers.get('retry-after'), '17')
  assert.equal(attempts, 2)
})

test('a late availability failure keeps a 403 in diagnostics after the heartbeat', { timeout: 4000 }, async t => {
  const waiting = Promise.withResolvers()
  const post = await client(t, () => waiting.promise, { heartbeatMs: 15 })
  const response = await post({ stream: true })
  waiting.reject(new SignInError('unavailable', 'model_availability', 403))
  const data = await response.text()
  assert.match(data, /"status":403/)
  assert.doesNotMatch(data, /DONE/)
  const record = readFileSync(path.join(dir, 'requests.jsonl'), 'utf8').trim().split('\n')
    .map(row => JSON.parse(row)).find(row => row.requestId === response.headers.get('x-request-id'))
  assert.equal(record.stage, 'model_availability')
  assert.equal(record.status, 403)
})

test('a marker without assistant output cannot finish a chat successfully', async t => {
  const post = await client(t, () => new Response(event({ type: 'response.completed' })))
  const response = await post({ model: DEFAULT_MODEL, stream: true })
  assert.equal(response.status, 502)
})

test('upstream access errors survive recovery and stream translation without a replay', async t => {
  let attempts = 0
  const post = await client(t, () => {
    attempts++
    if (attempts === 1) return new Response(answer(''))
    if (attempts === 2) return new Response('', { status: 402 })
    return new Response(event({ type: 'response.failed', response: { error: { status: 403, message: 'private' } } }))
  })
  assert.equal((await post({ tools: [{ type: 'function', function: { name: 'lookup' } }] })).status, 402)
  assert.equal(attempts, 2)
  const result = await post({ model: DEFAULT_MODEL, stream: true })
  assert.equal(result.status, 403)
  assert.doesNotMatch(await result.text(), /private|model_not_free|DONE/)
  assert.equal(attempts, 3)
})

test('a required tool cannot silently turn into a text answer', async t => {
  let attempts = 0
  const post = await client(t, () => {
    attempts++
    return new Response(answer(JSON.stringify({ status: 'done', content: 'hello', tool_calls: [] })))
  })
  const tools = [{ type: 'function', function: { name: 'read' } }]
  assert.equal((await post({ tool_choice: 'required', tools })).status, 502)
  assert.equal(attempts, 3)
  assert.equal((await post({ tool_choice: 'required' })).status, 400)
})

test('a persistent native tool loop switches to classic once on the last attempt', async t => {
  const routes = []
  const post = await client(t, (_, route) => {
    routes.push(route)
    if (route === CLASSIC_PATH) {
      return new Response(answer(JSON.stringify({ status: 'continue', tool_calls: [{ name: 'read', arguments: {} }] })))
    }
    return new Response(event({ type: 'veniceai:tool_call_generation.in_progress', detected_tools: [{ name: 'read', type: 'Unrecognized' }] }) +
      event({ type: 'response.output_text.delta', delta: '{"status":"done","content":"tool unavailable"}' }) +
      event({ type: 'response.completed' }))
  })
  const result = await post({ model: DEFAULT_MODEL, tools: [{ type: 'function', function: { name: 'read' } }] })
  assert.deepEqual(routes, [INFERENCE_PATH, INFERENCE_PATH, CLASSIC_PATH])
  assert.equal((await result.json()).choices[0].message.tool_calls[0].function.name, 'read')
})

test('a credit-only model does not invalidate the session or start an SSE stream', async t => {
  const post = await client(t, () => { throw new SignInError('credit-only', 'model_availability', 403) })
  const r = await post({ stream: true })
  assert.equal(r.status, 403)
  assert.equal((await r.json()).error.code, 'model_not_free')
  const state = await (await fetch(new URL('/health', r.url))).json()
  assert.equal(state.lastChat, null)
})

test('diagnostics record recovery without saving prompt, reasoning or arguments', async t => {
  const tools = [{ type: 'function', function: {
    name: 'lookup', parameters: { properties: { key: { type: 'string' } }, required: ['key'] },
  } }]
  let attempts = 0
  const post = await client(t, () => {
    const key = attempts++ ? 'private-key' : 123
    return new Response(line({ kind: 'content', reasoning_content: 'private-thought' }) +
      answer(JSON.stringify({ tool_calls: [{ name: 'lookup', arguments: { key } }] })))
  })
  const response = await post({ tools })
  assert.equal(response.status, 200)
  await response.text()
  const records = readFileSync(path.join(dir, 'requests.jsonl'), 'utf8')
  const row = records.trim().split('\n').map(JSON.parse).find(r => r.requestId === response.headers.get('x-request-id'))
  assert.doesNotMatch(records, /private-(?:input|key|thought)/)
  assert.equal(row.dropped, 1)
  assert.equal(row.retries, 1)
  assert.equal(row.toolCalls, 1)
  assert.ok(!row.recoveryFailed)
  assert.ok(row.firstVisibleMs >= row.firstReasoningMs)
})

test('diagnostic report includes the rotated file and separates availability from tool failures', t => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'provider-report-'))
  t.after(() => rmSync(tmp, { force: true, recursive: true }))
  const exec = (...args) => execFileSync(process.execPath, [
    fileURLToPath(new URL('../scripts/report-requests.mjs', import.meta.url)), ...args, '--json',
  ], { env: { ...process.env, VENICE_WEB_CONFIG_DIR: tmp }, encoding: 'utf8' })
  assert.equal(JSON.parse(exec()).requests, 0)
  const row = values => JSON.stringify({ model: flash, status: 200, elapsedMs: 30, ...values }) + '\n'
  writeFileSync(path.join(tmp, 'requests.jsonl.1'), row({ model: 'private-id' }) + row({ status: 504, stage: 'headers' }) +
    row({ dropped: 1, retries: 1, compactions: 2, caretRewrite: true, protectedCarets: 4, savedToolChars: 600 }))
  writeFileSync(path.join(tmp, 'requests.jsonl'), row({ elapsedMs: 60, toolCalls: 2, content: 'private-input' }) +
    row({ elapsedMs: 700, status: 403, stage: 'model_availability' }) + 'incomplete line')
  const output = exec()
  assert.doesNotMatch(output, /private-|incomplete line/)
  const report = JSON.parse(exec('3'))
  assert.equal(report.malformed, 1)
  assert.equal(report.requests, 3)
  assert.equal(report.summary.length, 1)
  const [summary] = report.summary
  assert.equal(summary.medianMs, 45)
  assert.equal(summary.p95Ms, 60)
  assert.equal(summary.unavailable, 1)
  assert.equal(summary.availability.unknown, 1)
  assert.equal(summary.tools, 2)
  assert.equal(summary.dropped, 1)
  assert.equal(summary.retries, 1)
  assert.equal(summary.recoveryFailed, 0)
  assert.equal(summary.compactions, 2)
  assert.equal(summary.caretRewrites, 1)
  assert.equal(summary.protectedCarets, 4)
  assert.equal(summary.savedToolChars, 600)
  assert.equal(summary.headerTimeouts, 0)
  assert.equal(JSON.parse(exec('4')).summary[0].headerTimeouts, 1)
  assert.deepEqual(summary.status, { 200: 2, 403: 1 })
})
