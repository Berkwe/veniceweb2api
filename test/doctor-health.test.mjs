import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

test('doctor checks custom endpoints only on request, with the saved path and no session data', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'doctor-remote-'))
  const config = path.join(dir, 'opencode.json')
  const requests = []
  const server = createServer((req, res) => {
    requests.push([req.url, req.headers.authorization, req.headers.cookie])
    res.end(JSON.stringify({ data: [{ id: 'sample' }] }))
  })
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseURL = 'http://127.0.0.1:' + server.address().port + '/custom/v1/'
  writeFileSync(config, JSON.stringify({ providers: { 'venice-web': { settings: { baseURL } } } }))
  const run = (...args) => promisify(execFile)(process.execPath, [fileURLToPath(new URL('../src/doctor.mjs', import.meta.url)), ...args], {
    env: { ...process.env, OPENCODE_CONFIG: config, VENICE_WEB_SESSION: path.join(dir, 'none'),
      VENICE_WEB_PROVIDER_ID: 'venice-web', VENICE_WEB_LOG_FILE: '' },
  })
  assert.match((await run()).stdout, /Remote availability unverified/)
  assert.deepEqual(requests, [])
  assert.match((await run('--probe-remote')).stdout, /ok +remote model list/)
  assert.deepEqual(requests, [['/custom/v1/models', undefined, undefined]])
})

test('doctor separates local availability from the last chat status', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'doctor-health-'))
  const config = path.join(dir, 'opencode.json')
  writeFileSync(config, JSON.stringify({ providers: { 'venice-web': { models: {} } } }))
  writeFileSync(path.join(dir, 'session.json'), JSON.stringify({ client: 'fixture', userAgent: 'fixture' }))
  let lastChat = { status: 403, stage: 'access_denied', at: '2026-12-14T04:25:42Z' }
  const server = createServer((req, res) => {
    res.end(JSON.stringify({ provider: 'venice-web', ok: lastChat.status === 200, lastChat }))
  })
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const run = () => promisify(execFile)(process.execPath, [fileURLToPath(new URL('../src/doctor.mjs', import.meta.url))], {
    env: { ...process.env, HOME: dir, OPENCODE_CONFIG: config, VENICE_WEB_SESSION: path.join(dir, 'session.json'),
      VENICE_WEB_HOST: '127.0.0.1', VENICE_WEB_PROVIDER_ID: 'venice-web', VENICE_WEB_TRANSPORT: 'fetch',
      VENICE_WEB_LOG_FILE: '', VENICE_WEB_PORT: String(server.address().port) },
  })
  await assert.rejects(run(), error => {
    assert.match(error.stdout, /ok +proxy on .*health HTTP 200/)
    assert.match(error.stdout, /FAIL +last chat - HTTP 403 \(access_denied\)/)
    return error.code === 1
  })
  lastChat = { ...lastChat, status: 200, stage: 'completed' }
  assert.match((await run()).stdout, /ok +last chat - HTTP 200/)
})
