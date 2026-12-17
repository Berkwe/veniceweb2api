import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { atomicWritePrivateFile } from '../src/lib/private-file.mjs'

const dir = mkdtempSync(path.join(tmpdir(), 'venice-client-test-'))
process.env.VENICE_WEB_SESSION = path.join(dir, 'session.json')
process.env.VENICE_WEB_TRANSPORT = 'fetch'
const { SignInError, loadSession, mintToken, resetSessionCache, upstreamChat, veneziaFetch } = await import('../src/lib/venice.mjs')
const file = process.env.VENICE_WEB_SESSION
const jwt = (sub = 'user-test') => `header.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, sub })).toString('base64url')}.signature`
const freeCatalogue = id => Response.json({ text: { models: [{ id, active: true, usesCredits: false }] } })
const saved = () => JSON.parse(readFileSync(file, 'utf8'))
test.after(() => rmSync(dir, { recursive: true, force: true }))
test.beforeEach(() => {
  resetSessionCache()
  atomicWritePrivateFile(file, JSON.stringify({ client: 'test-cookie', userAgent: 'test UA', uid: 'user-test', sessionId: 'sid-test', access: jwt(), expires: 0 }))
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
