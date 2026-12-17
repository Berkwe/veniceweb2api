#!/usr/bin/env node
// Offline, wall-clock streaming exercise. The only socket opened is loopback.
// "full" uses the production 15 s heartbeat and 120 s stream idle limit.
import { strict as assert } from 'node:assert'
import { createServer as http } from 'node:http'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { performance } from 'node:perf_hooks'

const mode = process.argv[2] ?? 'full'
if (!['full', 'quick'].includes(mode)) throw Error('Usage: node scripts/bench-stream.mjs [full|quick]')
const tick = mode === 'full' ? 15000 : 120
process.env.VENICE_WEB_STREAM_IDLE_MS = String(8 * tick)
process.env.VENICE_WEB_LOG_FILE = ''
process.env.VENICE_WEB_DIAGNOSTICS = '0'
process.env.VENICE_WEB_DEBUG = ''
process.env.VENICE_WEB_DUMP = ''
const { createServer } = await import('../src/lib/server.mjs')
const print = console.log
console.log = console.warn = () => {}
const start = performance.now()
const elapsed = () => Math.round(performance.now() - start)
const frame = content => Buffer.from(JSON.stringify({ kind: 'content', content }) + '\n')
const marker = 'stream-ç-✓'
const counts = new Map()
const cancellations = new Set()
const aborts = new Set()
const slow = ['late-success', 'late-rate', 'idle', 'disconnect', 'fragmented', 'no-headers']
async function chat(body, route, signal) {
  const test = body.prompt[0].content
  counts.set(test, (counts.get(test) ?? 0) + 1)
  signal.addEventListener('abort', () => aborts.add(test), { once: true })
  if (test.startsWith('late-')) await delay(2.4 * tick, undefined, { signal })
  if (test === 'no-headers') await delay(6 * tick, undefined, { signal })
  if (test === 'late-rate') return new Response('', { status: 429, headers: { 'retry-after': '3' } })
  if (test === 'idle' || test === 'disconnect') return new Response(new ReadableStream({
    cancel() { cancellations.add(test) },
  }))
  if (test === 'fragmented') {
    let part = 0
    const line = frame(marker)
    const split = line.indexOf(195) + 1
    return new Response(new ReadableStream({
      async pull(c) {
        if (part++ === 0) c.enqueue(line.subarray(0, split))
        else {
          await delay(3.5 * tick, undefined, { signal })
          c.enqueue(line.subarray(split))
          c.close()
        }
      },
    }))
  }
  return new Response(frame(marker))
}

const server = http(createServer({ chat, heartbeatMs: tick, headersTimeoutMs: 4 * tick, maxConcurrent: 32 })).listen(0, '127.0.0.1')
await once(server, 'listening')
const endpoint = 'http://127.0.0.1:' + server.address().port + '/v1/chat/completions'
async function exercise(test) {
  const controller = new AbortController()
  const res = await fetch(endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-v4-1-flash-1214', stream: true,
      messages: [{ role: 'user', content: test }] }),
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10 * tick + 3000)]),
  })
  assert.equal(res.status, 200)
  const headersMs = elapsed()
  let raw = ''
  const decoder = new TextDecoder()
  for await (const data of res.body) {
    raw += decoder.decode(data, { stream: true })
    if (test === 'disconnect') break
  }
  if (test === 'disconnect') controller.abort()
  raw += decoder.decode()
  const keepalives = raw.split(': keepalive').length - 1
  const done = raw.split('[DONE]').length - 1
  if (slow.includes(test)) assert.ok(keepalives > 0, test)
  if (['late-rate', 'idle', 'no-headers'].includes(test)) {
    assert.equal(done, 0)
    assert.ok(raw.includes(test === 'late-rate' ? '"status":429' : '"status":504'))
    assert.ok(!raw.includes(marker))
  } else if (test === 'disconnect') assert.equal(done, 0)
  else {
    assert.equal(done, 1)
    assert.equal(raw.split(marker).length, 2)
  }
  return { test, headersMs, endMs: elapsed(), keepalives, done }
}
try {
  const outcomes = await Promise.all(slow.map(exercise))
  const probes = await Promise.all(Array.from({ length: 32 }, (_, i) => exercise('probe-' + i)))
  assert.deepEqual([...cancellations].sort(), ['disconnect', 'idle'])
  assert.ok(aborts.has('disconnect'))
  assert.ok(aborts.has('no-headers'))
  assert.equal(counts.size, slow.length + probes.length)
  assert.ok([...counts.values()].every(n => n === 1))
  print(JSON.stringify({ mode, heartbeatMs: tick, headersTimeoutMs: 4 * tick, idleMs: 8 * tick, elapsedMs: elapsed(),
    outcomes, cancelled: [...cancellations], followUpPass: probes.length, attempts: counts.size }))
} finally {
  server.close()
  server.closeAllConnections()
}
