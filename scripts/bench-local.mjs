#!/usr/bin/env node
// Deterministic loopback load test. The injected transport never contacts Venice.
import { createServer as http } from 'node:http'
import { once } from 'node:events'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { strict as assert } from 'node:assert'

process.env.VENICE_WEB_LOG_FILE = ''
process.env.VENICE_WEB_DEBUG = ''
process.env.VENICE_WEB_DUMP = ''
process.env.VENICE_WEB_DIAGNOSTICS = '0'
const { createServer } = await import('../src/lib/server.mjs')
const [count, clients] = process.argv.slice(2).map(Number)
if (!Number.isInteger(count) || count < 10 || !Number.isInteger(clients) || clients < 1 || clients > 64) {
  throw new Error('Usage: node scripts/bench-local.mjs REQUESTS CLIENTS')
}
const print = console.log
console.log = console.warn = () => {}
const start = performance.now()
const event = data => 'data: ' + JSON.stringify(data) + '\n\n'
const token = i => 'test-' + i + '-\u00e7'
const tools = [{
  type: 'function', function: { name: 'lookup', parameters: {
    type: 'object', properties: { key: { type: 'string' } }, required: ['key'],
  } },
}]
const attempts = new Map()
const encoder = new TextEncoder()
const scenarios = ['classic', 'agent', 'tool', 'direct', 'pair', 'truncated', 'badType', 'rate', 'corrupt', 'wrongModel']
const score = Object.fromEntries(scenarios.map(name => [name, 0]))
let invocations = 0
async function chat(body) {
  const agent = !body.prompt
  const prompt = agent ? body.messages[0].content[0].text : body.prompt[0].content
  const i = Number(prompt.match(/^ID=(\d+)/)[1])
  const scenario = scenarios[i % scenarios.length]
  const retry = attempts.has(i)
  attempts.set(i, (attempts.get(i) ?? 0) + 1)
  invocations++
  if (scenario === 'rate') return new Response('', { status: 429, headers: { 'retry-after': '3' } })
  if (scenario === 'wrongModel') return Response.json({ kind: 'meta', servingModelId: 'unavailable' })
  const call = k => ({ name: 'lookup', arguments: { key: k } })
  let content = token(i)
  if (scenario === 'direct') content = JSON.stringify({ status: 'done', content, tool_calls: [] })
  if (['tool', 'pair', 'truncated', 'badType'].includes(scenario)) {
    const calls = [call(scenario === 'badType' && !retry ? i : content)]
    if (scenario === 'pair') calls.push(call('second-' + i))
    content = JSON.stringify({ status: 'continue', tool_calls: calls })
    if (scenario === 'truncated' && !retry) content = content.slice(0, -7)
  }
  let raw
  if (agent) {
    raw = event({ type: 'response.output_text.delta', delta: content })
    if (scenario === 'corrupt') raw += 'data: {"type":\n\n'
    raw += event({ type: 'response.completed' })
  } else {
    raw = JSON.stringify({ kind: 'content', content }) + '\n'
  }
  const bytes = encoder.encode(raw)
  const cut = Math.max(1, bytes.indexOf(195) + 1)
  await sleep(i % 5)
  return new Response(new ReadableStream({ start(c) {
    c.enqueue(bytes.slice(0, cut))
    c.enqueue(bytes.slice(cut))
    c.close()
  } }))
}
// Exercise all requested clients. The separate admission tests drive overload.
const server = http(createServer({ chat, maxConcurrent: clients })).listen(0, '127.0.0.1')
await once(server, 'listening')
const endpoint = 'http://127.0.0.1:' + server.address().port + '/v1/chat/completions'
const times = []
const errors = []
const ids = new Set()
async function exercise(i) {
  const scenario = scenarios[i % scenarios.length]
  const agent = ['agent', 'corrupt'].includes(scenario)
  const stream = Math.floor(i / scenarios.length) % 2 === 0
  const toolMode = ['tool', 'direct', 'pair', 'truncated', 'badType'].includes(scenario)
  const message = { role: 'user', content: 'ID=' + i + '\n' + 'sample result '.repeat(i % 100 < 10 ? 4096 : 32) }
  const begin = performance.now()
  const res = await fetch(endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: agent ? 'deepseek-v4-1-flash-uncensored' : 'deepseek-v4-1-flash-1214',
      messages: [message], stream, tools: toolMode ? tools : [],
    }), signal: AbortSignal.timeout(10000),
  })
  const raw = await res.text()
  times.push(performance.now() - begin)
  const id = res.headers.get('x-request-id')
  assert.ok(id && !ids.has(id), 'request id')
  ids.add(id)
  assert.equal(attempts.get(i), ['truncated', 'badType'].includes(scenario) ? 2 : 1, 'attempts')
  attempts.delete(i)
  if (scenario === 'rate') {
    assert.equal(res.status, 429)
    assert.equal(res.headers.get('retry-after'), '3')
    return
  }
  if (scenario === 'wrongModel') {
    assert.equal(res.status, 502)
    return
  }
  if (scenario === 'corrupt') {
    assert.equal(res.status, stream ? 200 : 502)
    assert.ok(raw.includes('error') && !raw.includes('[DONE]'))
    return
  }
  assert.equal(res.status, 200)
  let text = '', finish, calls = []
  if (stream) {
    assert.equal(raw.split('data: [DONE]').length, 2)
    const parts = raw.split('\n').filter(s => s.startsWith('data: {')).map(s => JSON.parse(s.slice(6)))
    for (const { choices: [choice] } of parts) {
      text += choice.delta.content ?? ''
      if (choice.delta.tool_calls) calls.push(...choice.delta.tool_calls)
      if (choice.finish_reason) finish = choice.finish_reason
    }
  } else {
    const choice = JSON.parse(raw).choices[0]
    text = choice.message.content
    calls = choice.message.tool_calls ?? []
    finish = choice.finish_reason
  }
  if (toolMode && scenario !== 'direct') {
    assert.equal(finish, 'tool_calls')
    assert.equal(calls.length, scenario === 'pair' ? 2 : 1)
    assert.equal(new Set(calls.map(c => c.id)).size, calls.length)
    for (const [n, call] of calls.entries()) {
      assert.equal(call.function.name, 'lookup')
      assert.deepEqual(JSON.parse(call.function.arguments), { key: n ? 'second-' + i : token(i) })
    }
  } else {
    assert.equal(finish, 'stop')
    assert.equal(text, token(i))
  }
}
let cursor = 0
async function worker() {
  while (cursor < count) {
    const i = cursor++
    const task = scenarios[i % scenarios.length]
    try {
      await exercise(i)
      score[task]++
    } catch (error) {
      errors.push({ i, task, reason: error.message.slice(0, 90) })
    }
  }
}
try {
  await Promise.all(Array.from({ length: clients }, worker))
  times.sort((a, b) => a - b)
  const percentile = q => Math.round(times[Math.ceil(times.length * q) - 1])
  print(JSON.stringify({ count, clients, score, invocations, uniqueIds: ids.size,
    elapsedMs: Math.round(performance.now() - start), medianMs: percentile(.5), p95Ms: percentile(.95),
    maxRssMiB: Math.round(process.resourceUsage().maxRSS / 1024), failed: errors.length, examples: errors.slice(0, 3) }))
  if (errors.length) process.exitCode = 1
} finally {
  server.close()
  server.closeAllConnections()
}
