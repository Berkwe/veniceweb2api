import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer as http } from 'node:http'
import { EventEmitter, once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createAdmission, withHeadersTimeout, withRetryAfter } from '../src/lib/admission.mjs'

const dir = mkdtempSync(path.join(tmpdir(), 'venice-admission-'))
test.after(() => rmSync(dir, { recursive: true, force: true }))
process.env.VENICE_WEB_CONFIG_DIR = dir
process.env.VENICE_WEB_SESSION = path.join(dir, 'session.json')
process.env.VENICE_WEB_TRANSPORT = 'fetch'
process.env.VENICE_WEB_DIAGNOSTICS = '0'
process.env.VENICE_WEB_CHAT_ROUTE = 'classic'
process.env.VENICE_WEB_JUDGE = '1'
delete process.env.VENICE_WEB_JUDGE_MODEL
delete process.env.VENICE_WEB_LOG_FILE
delete process.env.VENICE_WEB_DUMP
writeFileSync(process.env.VENICE_WEB_SESSION, JSON.stringify({
  client: 'fixture', userAgent: 'test', sessionId: 'mock', access: 'mock', expires: Date.now() + 3600000,
}))
const { createServer } = await import('../src/lib/server.mjs')
const localFetch = globalThis.fetch
const model = 'deepseek-v4-1-flash-1214'
const messages = [{ role: 'user', content: 'hello' }]
const classic = content => new Response(JSON.stringify({ kind: 'content', content }) + '\n')
const limited = delay => new Response(null, { status: 429, headers: delay === null ? {} : { 'retry-after': delay } })

async function api(t, options) {
  const server = http(createServer(options)).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  const base = 'http://127.0.0.1:' + server.address().port
  const post = (url, body, signal) => localFetch(base + url, {
    method: 'POST', body: JSON.stringify(body), signal: signal ?? AbortSignal.timeout(10000),
  })
  return {
    get: async url => (await localFetch(base + url, { signal: AbortSignal.timeout(10000) })).json(),
    post, chat: (body, signal) => post('/v1/chat/completions', { model, messages, stream: false, ...body }, signal),
  }
}

test('a chat awaiting headers times out once and releases its slot before another request', { timeout: 5000 }, async t => {
  let attempts = 0
  const client = await api(t, { maxConcurrent: 1, headersTimeoutMs: 65, heartbeatMs: 5, chat: async (body, route, signal) => {
    if (++attempts > 2) return classic('ok')
    await once(signal, 'abort')
    signal.throwIfAborted()
  } })
  const result = await client.chat()
  assert.equal(result.status, 504)
  assert.equal((await result.json()).error.type, 'timeout_error')
  assert.equal(attempts, 1)
  const stream = await client.chat({ stream: true })
  const text = await stream.text()
  assert.match(text, /^: keepalive/)
  assert.match(text, /"type":"timeout_error"/)
  assert.match(text, /"status":504/)
  assert.doesNotMatch(text, /\[DONE\]/)
  assert.equal(attempts, 2)
  const health = await client.get('/health')
  assert.equal(health.admission.active, 0)
  assert.equal(health.lastChat.stage, 'headers')
  assert.equal(health.lastChat.status, 504)
  assert.equal((await client.chat()).status, 200)
})

test('a late response is discarded and a stuck transport does not retain capacity', { timeout: 5000 }, async t => {
  const pending = Promise.withResolvers()
  const cancelled = Promise.withResolvers()
  let count = 0
  const client = await api(t, { maxConcurrent: 1, headersTimeoutMs: 40, chat: () =>
    ++count === 1 ? pending.promise : classic('ok') })
  const first = await client.chat()
  assert.equal(first.status, 504)
  assert.equal((await client.chat()).status, 200)
  pending.resolve(new Response(new ReadableStream({ cancel() { cancelled.resolve() } })))
  await cancelled.promise
  assert.equal(count, 2)
})

test('a broken or stalled response body never masks a rate limit on initial or recovery calls', { timeout: 5000 }, async t => {
  const failed = () => new Response(new ReadableStream({ start(c) { c.error(new Error('fixture')) } }),
    { status: 429, headers: { 'Retry-After': '17' } })
  const stalled = () => new Response(new ReadableStream({ cancel() { return new Promise(() => {}) } }), { status: 429 })
  const queue = [failed(), classic('prose'), failed(), classic('prose'), stalled(),
    new Response(JSON.stringify({ kind: 'error', error: { status: 429, message: 'busy' } }) + '\n')]
  let sent = 0
  const client = await api(t, { chat: () => { sent++; return queue.shift() } })
  const tools = [{ type: 'function', function: { name: 'read' } }]
  for (const [body, delay, calls] of [[{}, '17', 1], [{ tools }, '17', 3], [{ tools }, null, 5], [{}, null, 6]]) {
    const r = await client.chat(body)
    assert.equal(r.status, 429)
    assert.equal((await r.json()).error.type, 'rate_limit_error')
    assert.equal(r.headers.get('retry-after'), delay)
    assert.equal(sent, calls)
  }
})

test('the header deadline ends on receipt and preserves downstream cancellation', async () => {
  let received
  const send = async (body, route, signal) => {
    received = signal
    return classic('ok')
  }
  assert.equal(withHeadersTimeout(send, 0), send)
  for (const invalid of [-1, '', '0.5', '0x00', '99999999999']) assert.notEqual(withHeadersTimeout(send, invalid), send)
  const controller = new AbortController()
  const chat = withHeadersTimeout(send, 5)
  const response = await chat({}, '/chat', controller.signal)
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(received.aborted, false)
  assert.match(await response.text(), /ok/)
  controller.abort()
  assert.equal(received.reason, controller.signal.reason)
  await assert.rejects(chat({}, '/chat', controller.signal), { name: 'AbortError' })
})

test('only explicit zero disables admission and each slot is released exactly once', () => {
  for (const raw of ['', ' ', 'Infinity', '-1', '1.1', '0x0', '8xyz', '9007199254740992']) {
    assert.equal(createAdmission(raw).snapshot().limit, 8)
  }
  const unlimited = createAdmission('0')
  const slots = Array.from({ length: 30 }, () => new EventEmitter())
  for (const res of slots) assert.equal(unlimited.accept(res), true)
  assert.deepEqual(unlimited.snapshot(), { active: 30, limit: 0, rejected: 0 })
  slots.forEach((res, i) => {
    res.emit(i % 2 ? 'error' : 'finish')
    res.emit('close')
    assert.deepEqual(res.eventNames(), [])
  })
  assert.equal(unlimited.snapshot().active, 0)
})

test('chat and image limits are shared, management routes stay available, no queue is kept', { timeout: 15000 }, async t => {
  const started = Promise.withResolvers()
  const done = Promise.withResolvers()
  let upstream = 0
  process.env.VENICE_WEB_MAX_CONCURRENT = '1'
  const client = await api(t, { chat: async () => {
    upstream++
    started.resolve()
    await done.promise
    return classic('ok')
  } })
  delete process.env.VENICE_WEB_MAX_CONCURRENT
  const first = client.chat()
  try {
    await started.promise
    for (const url of ['/chat/completions', '/v1/images/generations', '/images/edits']) {
      const busy = await client.post(url, {})
      assert.equal(busy.status, 503)
      assert.equal(busy.headers.get('retry-after'), '1')
      assert.equal((await busy.json()).error.code, 'server_busy')
    }
    assert.ok((await client.get('/v1/models')).data.length)
    assert.equal((await client.post('/reload', {})).status, 200)
    const health = await client.get('/health')
    assert.deepEqual(health.admission, { active: 1, limit: 1, rejected: 3 })
    assert.equal(health.lastChat, null)
    assert.equal(upstream, 1)
  } finally {
    done.resolve()
  }
  assert.equal((await first).status, 200)
  assert.equal((await client.get('/health')).admission.active, 0)
  assert.equal((await client.chat({ stream: true })).status, 200)
  assert.equal(upstream, 2)
})

test('validation failure, provider error and disconnect all return capacity', { timeout: 15000 }, async t => {
  const started = Promise.withResolvers()
  const aborted = Promise.withResolvers()
  let calls = 0
  const client = await api(t, { maxConcurrent: 1, chat: async (body, route, signal) => {
    if (++calls === 1) throw new Error('test failure')
    if (calls === 2) {
      started.resolve()
      await once(signal, 'abort')
      aborted.resolve()
      signal.throwIfAborted()
    }
    return classic('ok')
  } })
  assert.equal((await client.post('/images/generations', {})).status, 400)
  assert.equal((await client.post('/images/edits', {})).status, 400)
  assert.equal((await client.chat({ messages: [] })).status, 400)
  assert.equal((await client.chat()).status, 502)
  const controller = new AbortController()
  const pending = client.chat({}, controller.signal)
  await started.promise
  assert.equal((await client.get('/health')).admission.active, 1)
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  await aborted.promise
  assert.equal((await client.get('/health')).admission.active, 0)
  assert.equal((await client.chat()).status, 200)
  assert.equal(calls, 3)
})

test('rate limit honors explicit seconds and HTTP dates per model without sleeping or replaying', async () => {
  let time = Date.UTC(2026, 11, 17)
  const a = { modelId: 'a' }, b = { modelId: 'b' }
  const responses = [limited('3'), classic('ok'), limited(new Date(time + 9000).toUTCString()), classic('again')]
  const { chat } = withRetryAfter(async () => responses.shift(), () => time)
  assert.equal((await chat(a, 'route-a')).status, 429)
  time += 1400
  const busy = await chat(a, 'route-b')
  assert.equal(busy.status, 429)
  assert.equal(busy.headers.get('retry-after'), '2')
  assert.equal((await chat(b)).status, 200)
  time += 1600
  assert.equal((await chat(a)).headers.get('retry-after'), new Date(time + 6000).toUTCString())
  time += 5999
  assert.equal((await chat(a)).headers.get('retry-after'), '1')
  time += 1
  assert.equal((await chat(a)).status, 200)
  assert.equal(responses.length, 0)
})

test('an absent, malformed, zero or expired delay never creates a cooldown', async () => {
  const delays = [null, 'bogus', '1.5', '-2', '0', new Date(0).toUTCString(), '3 seconds', '4, 10']
  const replies = [...delays.map(limited), new Response(null, { status: 503, headers: { 'retry-after': '5' } }), classic('ok')]
  const { chat } = withRetryAfter(async () => replies.shift())
  for (const _ of delays) assert.equal((await chat({ modelId: model })).status, 429)
  assert.equal((await chat({ modelId: model })).status, 503)
  assert.equal((await chat({ modelId: model })).status, 200)
})

test('late rate limits cannot shorten a longer one or repopulate it across reload', async () => {
  const first = Promise.withResolvers()
  const second = Promise.withResolvers()
  const third = Promise.withResolvers()
  const replies = [first.promise, second.promise, third.promise, classic('fresh')]
  const { chat, reset } = withRetryAfter(async () => replies.shift(), () => 100)
  const body = { modelId: model }
  const a = chat(body), b = chat(body), c = chat(body)
  second.resolve(limited('10000000'))
  await b
  first.resolve(limited('1'))
  await a
  assert.equal((await chat(body)).headers.get('retry-after'), '86400')
  await assert.rejects(chat(body, undefined, AbortSignal.abort()), { name: 'AbortError' })
  reset()
  third.resolve(limited('5'))
  await c
  assert.equal((await chat(body)).status, 200)
})

test('a provider limit thrown before generation pauses only the affected model', async () => {
  let sent = 0
  const { chat } = withRetryAfter(async () => {
    if (++sent === 1) throw Object.assign(new Error('rate limit'), { status: 429, retryAfter: '5' })
    return classic('ok')
  }, () => 10)
  await assert.rejects(chat({ modelId: model }), { status: 429, retryAfter: '5' })
  const blocked = await chat({ modelId: model })
  assert.equal(blocked.status, 429)
  assert.equal(blocked.headers.get('retry-after'), '5')
  assert.equal(sent, 1)
  assert.equal((await chat({ modelId: 'other' })).status, 200)
})

test('a provider 429 during judging pauses the next generation until reload', async t => {
  let sent = 0
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/mint')) return Response.json({ token: 'test-only' })
    if (++sent === 2) return limited('60')
    return classic('{"status":"done","content":"ok","tool_calls":[]}')
  })
  const client = await api(t)
  const result = await client.chat({
    messages: [...messages, { role: 'tool', content: 'ok' }],
    tools: [{ type: 'function', function: { name: 'read' } }],
  })
  assert.equal(result.status, 200)
  assert.equal(sent, 2)
  const blocked = await client.chat()
  assert.equal(blocked.status, 429)
  assert.ok(Number(blocked.headers.get('retry-after')) > 0)
  assert.equal(sent, 2)
  assert.equal((await client.post('/reload', {})).status, 200)
  assert.equal((await client.chat()).status, 200)
  assert.equal(sent, 3)
})

test('a provider limit during format recovery propagates and suppresses further calls for that model', async t => {
  let sent = 0
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/mint')) return Response.json({ token: 'test-only' })
    if (++sent === 1) return classic('Missing required action')
    return sent === 2 ? limited('45') : classic('available')
  })
  const client = await api(t)
  const result = await client.chat({
    tool_choice: 'required', tools: [{ type: 'function', function: { name: 'read' } }],
  })
  assert.equal(result.status, 429)
  assert.equal(result.headers.get('retry-after'), '45')
  assert.equal((await result.json()).error.type, 'rate_limit_error')
  assert.equal(sent, 2)
  const other = await client.chat({ model: 'deepseek-v4-1-flash-uncensored' })
  assert.equal(other.status, 200)
  const blocked = await client.chat({ stream: true })
  assert.equal(blocked.status, 429)
  assert.ok(Number(blocked.headers.get('retry-after')) > 0)
  assert.equal(sent, 3)
})
