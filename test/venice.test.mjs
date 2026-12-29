import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { atomicWritePrivateFile } from '../src/lib/private-file.mjs'

const dir = mkdtempSync(path.join(tmpdir(), 'venice-client-test-'))
process.env.VENICE_WEB_SESSION = path.join(dir, 'session.json')
process.env.VENICE_WEB_TRANSPORT = 'fetch'
const { SignInError, loadSession, mintToken, resetSessionCache, serializeRequest, upstreamChat, veneziaFetch } = await import('../src/lib/venice.mjs')
const file = process.env.VENICE_WEB_SESSION
const jwt = (sub = 'user-test') => `header.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, sub })).toString('base64url')}.signature`
const freeCatalogue = id => Response.json({ text: { models: [{ id, active: true, usesCredits: false }] } })
const saved = () => JSON.parse(readFileSync(file, 'utf8'))
test.after(() => rmSync(dir, { recursive: true, force: true }))
test.beforeEach(() => {
  resetSessionCache()
  atomicWritePrivateFile(file, JSON.stringify({ client: 'test-cookie', userAgent: 'test UA', uid: 'user-test', sessionId: 'sid-test', access: jwt(), expires: 0 }))
})

test('request serialization is fresh for direct mutable callers and opt-in for server-owned mappings', () => {
  const direct = { modelId: 'm', value: 1 }
  assert.equal(JSON.parse(serializeRequest(direct)).value, 1)
  direct.value = 2
  assert.equal(JSON.parse(serializeRequest(direct)).value, 2)

  const owned = { modelId: 'm', value: 1 }
  const cached = serializeRequest(owned, true)
  owned.value = 2
  assert.equal(serializeRequest(owned), cached)
  assert.equal(JSON.parse(cached).value, 1)
})

test('concurrent startup and token mint share one session and persist rotated credentials', async (t) => {
  let mints = 0
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.match(url, /^https:\/\/clerk\.venice\.ai\/v1\/client\/sessions\/sid-test\/tokens/)
    assert.equal(init.redirect, 'error')
    assert.equal(init.headers.get('cookie'), '__client=test-cookie')
    mints++
    return Response.json({ jwt: jwt() }, { headers: { 'set-cookie': '__client=rotated-test-cookie; Path=/' } })
  })
  const tokens = await Promise.all(Array.from({ length: 8 }, () => mintToken()))
  assert.equal(mints, 1)
  assert.equal(new Set(tokens).size, 1)
  assert.equal(saved().client, 'rotated-test-cookie')
  assert.equal(saved().access, tokens[0])
  assert.ok(saved().expires > Date.now())
})

test('a late read cannot replace the state selected by a subsequent reload', async () => {
  const first = assert.rejects(loadSession(), { status: 409 })
  resetSessionCache()
  const current = await loadSession({ force: true })
  await first
  assert.equal(await loadSession(), current)
})

test('a stale response cannot save old state or clear a newer in-flight refresh', { timeout: 5000 }, async t => {
  const delays = [Promise.withResolvers(), Promise.withResolvers()]
  const started = [Promise.withResolvers(), Promise.withResolvers()]
  let requests = 0
  t.mock.method(globalThis, 'fetch', async () => {
    const n = requests++
    started[n]?.resolve()
    if (delays[n]) await delays[n].promise
    return Response.json({ jwt: jwt() }, { headers: { 'set-cookie': '__client=rotation-' + n + '; Path=/' } })
  })
  const old = assert.rejects(mintToken(), { status: 409 })
  await started[0].promise
  resetSessionCache()
  const current = mintToken()
  await started[1].promise
  delays[0].resolve()
  await old
  assert.equal(saved().client, 'test-cookie')
  const joined = mintToken()
  await new Promise(resolve => setImmediate(resolve))
  delays[1].resolve()
  assert.equal(await current, await joined)
  assert.equal(requests, 2)
  assert.equal(saved().client, 'rotation-1')
})

test('a rejected Clerk session is rediscovered before the next mint', async (t) => {
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls++
    if (calls === 1) return new Response('', { status: 401 })
    if (calls === 2) return Response.json({ response: { sessions: [
      { id: 'wrong', status: 'active', user: { id: 'other-user' } },
      { id: 'new-id', status: 'active', user: { id: 'user-test' } },
    ] } })
    assert.match(url, /\/sessions\/new-id\/tokens/)
    return Response.json({ jwt: jwt() })
  })
  await mintToken()
  assert.equal(calls, 3)
  assert.equal(saved().sessionId, 'new-id')
})

test('an account switch in a minted token is rejected', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ jwt: jwt('other-user') }))
  await assert.rejects(mintToken(), /account changed/)
})

test('inference refreshes a 401 token and preserves multipart image bytes', async (t) => {
  let inference = 0
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.redirect, 'error')
    if (url.includes('/tokens')) return Response.json({ jwt: jwt() })
    if (url.endsWith('/api/app/models')) return freeCatalogue('test-model')
    if (url.includes('/client_attestation/')) return Response.json({ token: 'test-attestation' })
    inference++
    assert.match(init.headers.get('content-type'), /^multipart\/form-data;/)
    assert.equal(init.headers.get('x-venice-client-attestation'), 'test-attestation')
    const form = await new Response(init.body, { headers: init.headers }).formData()
    assert.equal(JSON.parse(form.get('request')).modelId, 'test-model')
    assert.deepEqual(Buffer.from(await form.get('media.picture').arrayBuffer()), Buffer.from([0, 255, 128]))
    return new Response('answer', { status: inference === 1 ? 401 : 200 })
  })
  const response = await upstreamChat({ modelId: 'test-model' }, undefined, undefined, [{ mediaId: 'picture', mimeType: 'image/png', data: Buffer.from([0, 255, 128]) }])
  assert.equal(await response.text(), 'answer')
  assert.equal(inference, 2)
})

test('destination and Cloudflare guards fail closed', async (t) => {
  await assert.rejects(veneziaFetch('https://example.test/'), /unexpected upstream/)
  let headers
  t.mock.method(globalThis, 'fetch', async () => new Response('provider details', { status: 403, headers }))
  for (const stage of ['access_denied', 'challenge']) {
    headers = stage === 'challenge' ? { 'cf-mitigated': 'challenge' } : { 'content-type': 'text/html' }
    await assert.rejects(veneziaFetch('https://outerface.venice.ai/api/inference/test'), error =>
      error instanceof SignInError && error.status === 403 && error.stage === stage && !error.signIn)
  }
})

test('a missing or invalid session produces a sign-in error, not an upstream gateway error', async () => {
  rmSync(file)
  await assert.rejects(loadSession(), SignInError)
  atomicWritePrivateFile(file, 'not JSON')
  await assert.rejects(loadSession(), SignInError)
})

test('chat distinguishes sign-in failures from upstream outages and rate limits', async t => {
  const { createServer } = await import('../src/lib/server.mjs')
  const { createServer: httpServer } = await import('node:http')
  const { once } = await import('node:events')
  const request = globalThis.fetch
  const server = httpServer(createServer())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  let reply
  t.mock.method(globalThis, 'fetch', async url => url.endsWith('/api/app/models') ? freeCatalogue('deepseek-v4-1-flash-uncensored') : reply())
  const events = []
  t.mock.method(console, 'warn', (...args) => events.push(args.join(' ')))
  for (const [status, expected, stage] of [
    [401, 401, 'identity'], [403, 403, 'token'], [429, 429, 'token'],
    [500, 502, 'token'], [503, 503, 'token'], [504, 504, 'token'],
  ]) {
    reply = () => new Response('private provider details', { status })
    const response = await request(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({ model: 'deepseek-v4-1-flash-uncensored', messages: [{ role: 'user', content: 'test' }] }),
    })
    assert.equal(response.status, expected)
    const { error } = await response.json()
    assert.equal(error.message.includes('Sign in again'), expected === 401)
    assert.ok(events.at(-1).includes('stage=' + stage + ' HTTP=' + expected))
    assert.ok(events.at(-1).includes(response.headers.get('x-request-id')))
    assert.doesNotMatch(error.message + events.at(-1), /private provider details/)
    const health = await (await request(`http://127.0.0.1:${server.address().port}/health`)).json()
    assert.equal(health.ok, false)
    assert.equal(health.lastChat.status, expected)
    assert.equal(health.lastChat.stage, stage)
  }
  const replies = [
    Response.json({ jwt: jwt() }), Response.json({ token: 'mock' }),
    new Response('data: {"type":"response.output_text.delta","delta":"OK"}\n\ndata: {"type":"response.completed"}\n\n'),
  ]
  reply = () => replies.shift()
  const base = `http://127.0.0.1:${server.address().port}`
  replies.splice(2, 0, new Response('data: {"type":"response.incomplete"}\n\n'))
  const incomplete = await request(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: 'deepseek-v4-1-flash-uncensored', messages: [{ role: 'user', content: 'test' }], stream: false }),
  })
  assert.equal(incomplete.status, 502)
  assert.equal((await (await request(base + '/health')).json()).lastChat.stage, 'stream')
  const next = await request(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: 'deepseek-v4-1-flash-uncensored', messages: [{ role: 'user', content: 'test' }] }),
  })
  assert.match(await next.text(), /\[DONE\]/)
  const health = await (await request(base + '/health')).json()
  assert.equal(health.ok, true)
  assert.equal(health.lastChat.stage, 'completed')
})

test('Flash 1214 and Uncensored go straight to inference and preserve upstream errors', async t => {
  const routes = []
  const outcomes = [200, 403, 429]
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.includes('/tokens')) return Response.json({ jwt: jwt() })
    if (url.endsWith('/mint')) return Response.json({ token: 'mock' })
    assert.ok(!url.endsWith('/api/app/models'), 'no catalogue preflight for DeepSeek V4.1')
    routes.push([new URL(url).pathname, JSON.parse(init.body).modelId])
    return new Response('upstream', { status: outcomes.shift() })
  })
  const classic = 'deepseek-v4-1-flash-1214'
  const agent = 'deepseek-v4-1-flash-uncensored'
  assert.equal((await upstreamChat({ modelId: classic }, '/api/inference/chat')).status, 200)
  assert.equal((await upstreamChat({ modelId: agent })).status, 403)
  assert.equal((await upstreamChat({ modelId: classic }, '/api/inference/chat')).status, 429)
  assert.deepEqual(routes, [
    ['/api/inference/chat', classic], ['/api/inference/chat/agents/ad-hoc', agent], ['/api/inference/chat', classic],
  ])
})

test('a stale catalogue request refreshes once before a single generation', async t => {
  const modelId = 'catalogue-test-model'
  let checks = 0
  let sent = 0
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.includes('/tokens')) return Response.json({ jwt: jwt() })
    if (url.endsWith('/api/app/models')) {
      assert.equal(init.headers.has('content-type'), false)
      if (++checks === 1) return new Response('', { status: 401 })
      return Response.json({ text: { models: [{ id: modelId, active: true, usesCredits: false }] } })
    }
    if (url.endsWith('/mint')) return Response.json({ token: 'mock' })
    sent++
    return new Response('ok')
  })
  assert.equal((await upstreamChat({ modelId })).status, 200)
  assert.equal(checks, 2)
  assert.equal(sent, 1)
})

test('catalogue checks require an active free text entry with the exact id', async () => {
  const { freeInCatalogue, catalogueAvailability } = await import('../src/lib/venice.mjs')
  const id = 'catalogue-test-model'
  const model = { id, active: true, usesCredits: false }
  for (const catalogue of [
    null, { image: { models: [model] } }, { text: { models: [{ ...model, active: false }] } },
    { text: { models: [{ ...model, id: 'other' }, { id, active: true }] } },
  ]) assert.equal(freeInCatalogue(catalogue, id), false)
  const check = (...models) => catalogueAvailability({ text: { models } }, id)
  assert.equal(check(), 'not_listed')
  assert.equal(check({ ...model, active: false }), 'inactive')
  assert.equal(check({ ...model, usesCredits: true }), 'credits_required')
  assert.equal(check({ id, active: true }), 'unknown')
  assert.equal(check({ id, active: false }, model), 'free')
})

test('concurrent chats share one catalogue check and apply it per model', async t => {
  let checks = 0
  let generations = 0
  const modelId = 'catalogue-test-model'
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.includes('/tokens')) return Response.json({ jwt: jwt() })
    if (url.endsWith('/api/app/models')) {
      checks++
      await new Promise(resolve => setImmediate(resolve))
      return freeCatalogue(modelId)
    }
    if (url.endsWith('/mint')) return Response.json({ token: 'mock' })
    generations++
    return new Response('ok')
  })
  const [allowed, denied] = await Promise.allSettled([
    upstreamChat({ modelId }),
    upstreamChat({ modelId: 'missing-test-model' }),
  ])
  assert.equal(allowed.value.status, 200)
  assert.equal(denied.reason.stage, 'model_availability')
  assert.equal(checks, 1)
  assert.equal(generations, 1)
})

const flashRequest = signal => upstreamChat({ modelId: 'deepseek-v4-1-flash-1214' }, '/api/inference/chat', signal)

test('a cold burst shares preparation while each generation has its own response', async t => {
  let prepares = 0, dispatches = 0
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.includes('/tokens')) return Response.json({ jwt: jwt() })
    if (url.endsWith('/mint')) {
      prepares++
      await new Promise(resolve => setImmediate(resolve))
      return Response.json({ token: 'test-attestation' })
    }
    assert.equal(init.headers.get('x-venice-client-attestation'), 'test-attestation')
    return new Response(String(++dispatches))
  })
  const replies = await Promise.all(Array.from({ length: 32 }, () => flashRequest().then(r => r.text())))
  assert.equal(new Set(replies).size, 32)
  assert.equal(prepares, 1)
  assert.equal((await flashRequest()).status, 200)
  assert.equal(prepares, 1)
  assert.equal(dispatches, 33)
})

test('an aborted caller leaves shared preparation immediately without cancelling other requests', { timeout: 3000 }, async t => {
  let count = 0
  const start = Promise.withResolvers()
  const pending = Promise.withResolvers()
  const abort = new AbortController()
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.includes('/tokens')) return Response.json({ jwt: jwt() })
    if (url.endsWith('/mint')) {
      start.resolve()
      return pending.promise
    }
    count++
    return new Response('ok')
  })
  const rejected = assert.rejects(flashRequest(abort.signal), { name: 'AbortError' })
  const other = flashRequest()
  await start.promise
  abort.abort()
  await rejected
  assert.equal(count, 0)
  pending.resolve(Response.json({ token: 'test-attestation' }))
  assert.equal(await (await other).text(), 'ok')
  assert.equal(count, 1)
})

test('a shared 429 retains Retry-After and never causes a generation or a poisoned cache', async t => {
  let attempts = 0, dispatches = 0
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.includes('/tokens')) return Response.json({ jwt: jwt() })
    if (url.endsWith('/mint')) {
      await new Promise(resolve => setImmediate(resolve))
      return ++attempts === 1
        ? new Response('', { status: 429, headers: { 'Retry-After': '9' } })
        : Response.json({ token: 'test-attestation' })
    }
    dispatches++
    return new Response('ok')
  })
  const results = await Promise.allSettled([flashRequest(), flashRequest(), flashRequest()])
  assert.ok(results.every(r => r.status === 'rejected' && r.reason.status === 429 && r.reason.retryAfter === '9'))
  assert.equal(attempts, 1)
  assert.equal(dispatches, 0)
  assert.equal((await flashRequest()).status, 200)
  assert.equal(attempts, 2)
  assert.equal(dispatches, 1)
})

test('reloading during preparation isolates the new session from a late result', async t => {
  const pending = Promise.withResolvers(), start = Promise.withResolvers()
  let attempts = 0
  const used = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.includes('/tokens')) return Response.json({ jwt: jwt() })
    if (url.endsWith('/mint')) {
      if (++attempts === 1) { start.resolve(); return pending.promise }
      return Response.json({ token: 'new-test' })
    }
    used.push(init.headers.get('x-venice-client-attestation'))
    return new Response('ok')
  })
  const first = assert.rejects(flashRequest(), { status: 409 })
  await start.promise
  resetSessionCache()
  assert.equal((await flashRequest()).status, 200)
  pending.resolve(Response.json({ token: 'old-test' }))
  await first
  assert.equal((await flashRequest()).status, 200)
  assert.deepEqual(used, ['new-test', 'new-test'])
  assert.equal(attempts, 2)
})
