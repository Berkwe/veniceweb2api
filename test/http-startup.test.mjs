import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer as createHttpServer } from 'node:http'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer } from '../src/lib/server.mjs'

test('the CLI starts without a session and serves its model catalogue', { timeout: 20_000 }, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'venice-startup-'))
  const host = '127.0.0.1'
  const reservation = createHttpServer().listen(0, host)
  await once(reservation, 'listening')
  const port = String(reservation.address().port)
  await new Promise(resolve => reservation.close(resolve))
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/proxy.mjs', import.meta.url))], {
    cwd: dir, windowsHide: true,
    env: {
      ...process.env, VENICE_WEB_PORT: port, VENICE_WEB_HOST: host,
      VENICE_WEB_CONFIG_DIR: dir, VENICE_WEB_SESSION: path.join(dir, 'missing.json'),
      VENICE_WEB_LOG_FILE: '', VENICE_WEB_DUMP: '', VENICE_WEB_DEBUG: '',
    },
  })
  const closed = once(child, 'close')
  t.after(async () => {
    child.kill()
    await closed
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk })
  const base = 'http://' + host + ':' + port
  const deadline = Date.now() + 10_000
  while (!output.includes(base) && child.exitCode === null && Date.now() < deadline) await delay(25)
  assert.ok(output.includes(base), output)
  const get = async route => {
    const response = await fetch(base + route, { signal: AbortSignal.timeout(2500) })
    assert.equal(response.status, 200, output)
    return response.json()
  }
  assert.equal((await get('/health')).ok, false)
  assert.ok((await get('/v1/models')).data.some(m => m.id === 'deepseek-v4-1-flash-1214'))
})

test('proxy serves health and models over loopback without browser login', async (t) => {
  const handler = createServer({ startup: { failure: { stage: 'identity', status: 401 } } })
  const server = createHttpServer((req, res) => {
    handler(req, res).catch((error) => {
      res.writeHead(500)
      res.end(error.message)
    })
  })
  t.after(() => new Promise((resolve) => {
    server.close(resolve)
    server.closeAllConnections()
  }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  const health = await fetch(`${base}/health`)
  assert.equal(health.status, 200)
  // The endpoint is live even when `ok` is false because no session is stored.
  const snapshot = await health.json()
  assert.equal(snapshot.ok, false)
  assert.equal(snapshot.startupFailure.status, 401)
  const models = await fetch(`${base}/v1/models`)
  assert.equal(models.status, 200)
  const { data } = await models.json()
  assert.ok(data.some(m => m.id === 'deepseek-v4-1-flash-1214'))
  for (const model of data.filter(m => m.kind === 'chat')) {
    assert.ok(model.max_output_tokens <= model.context_length)
  }
})
