import test from 'node:test'
import assert from 'node:assert/strict'
import { toVeniceRequest } from '../src/lib/emulate.mjs'
import { openaiChunks } from '../src/lib/server.mjs'

const tools = [
  { type: 'function', function: { name: 'read', parameters: {
    type: 'object', properties: { path: { type: 'string' } }, required: ['path'],
  } } },
  { type: 'function', function: { name: 'grep', parameters: {
    type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' } },
    required: ['pattern', 'path'],
  } } },
  { type: 'function', function: { name: 'skill_read', parameters: {
    type: 'object', properties: { name: { type: 'string' } }, required: ['name'],
  } } },
  { type: 'function', function: { name: 'run_code', parameters: {
    type: 'object', properties: { description: { type: 'string' }, code: { type: 'string' } },
    required: ['description', 'code'],
  } } },
]

const body = {
  model: 'deepseek-v4-1-flash-1214',
  tools,
  messages: [{ role: 'system', content: 'Preserve the policy.' }, { role: 'user', content: 'Inspect the project.' }],
}

const roles = ['read', 'grep', 'skill_read', 'run_code']
const argsFor = (i, role) => ({
  read: { path: `file-${i}.txt` },
  grep: { pattern: `needle-${i}`, path: `src/file-${i}.txt` },
  skill_read: { name: `skill-${i}` },
  run_code: { description: `inspect-${i}`, code: `return ${i}` },
}[role])
const call = (i, role, suffix = '') => ({
  id: `call-${i}${suffix}`,
  type: 'function',
  function: { name: role, arguments: JSON.stringify(argsFor(i, role)) },
})
const result = (i, id = `call-${i}`, extra = '') => ({
  role: 'tool',
  tool_call_id: id,
  content: `head-${i}\n${'x'.repeat(2400)}\ntail-${i}${extra}`,
})

// A normal turn has one call. Every twelfth turn has two calls and deliberately
// returns their results in reverse order, exercising call-id/result-id mapping.
const pair = (i, parallel = i % 12 === 0 && i > 0) => {
  const role = roles[i % roles.length]
  if (!parallel) return [
    { role: 'assistant', content: i % 3 ? '' : `note-${i}`, tool_calls: [call(i, role)] },
    result(i),
  ]
  const otherRole = roles[(i + 1) % roles.length]
  return [
    { role: 'assistant', content: '', tool_calls: [call(i, role, '-a'), call(i, otherRole, '-b')] },
    result(i, `call-${i}-b`, '\nparallel-b'),
    result(i, `call-${i}-a`, '\nparallel-a'),
  ]
}

const toolResultEntries = request => request.messages
  .filter(message => message.role === 'user')
  .map(message => message.content?.[0]?.text)
  .filter(text => typeof text === 'string' && text.startsWith('{"tool_result"'))
  .map(text => JSON.parse(text).tool_result)

const sse = events => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')).body
const reply = value => sse([
  { type: 'response.output_text.delta', delta: JSON.stringify(value) },
  { type: 'response.completed' },
])
const quiet = { log() {}, warn() {} }

test('mixed tool history stays deterministic and preserves latest context', () => {
  const messages = [...body.messages]
  for (let i = 0; i < 80; i++) messages.push(...pair(i))
  messages.push({ role: 'user', content: 'Latest task sentinel-79' })
  const original = structuredClone(messages)
  const first = toVeniceRequest({ ...body, messages })
  const second = toVeniceRequest({ ...body, messages })
  const text = JSON.stringify(first.request)
  assert.deepEqual(messages, original)
  assert.equal(first.shortenedResults, second.shortenedResults)
  assert.equal(first.request.messages.length, second.request.messages.length)
  assert.match(text, /Preserve the policy/)
  assert.match(text, /Latest task sentinel-79/)
  assert.match(text, /head-79/)
  assert.match(text, /tail-79/)
  assert.ok(first.request.messages.length <= messages.length)

  // The history is genuinely mixed, not 80 copies of read: every tool has a
  // call in the source history and remains represented in the mapped request.
  assert.deepEqual(new Set(messages.flatMap(message => message.tool_calls ?? []).map(call => call.function.name)),
    new Set(roles))
  const mappedCalls = first.request.messages
    .flatMap(message => message.content ?? [])
    .filter(part => part.type === 'output_text')
    .flatMap(part => {
      try { return JSON.parse(part.text).tool_calls ?? [] } catch { return [] }
    })
  for (const role of roles) assert.ok(mappedCalls.some(call => call.name === role), role)

  // Every result keeps the assistant call id it belongs to, including the
  // deliberately reversed parallel results.
  const results = toolResultEntries(first.request)
  assert.ok(results.some(entry => entry.tool_call_id === 'call-12-a'))
  assert.ok(results.some(entry => entry.tool_call_id === 'call-12-b'))
  const parallelIndexA = results.findIndex(entry => entry.tool_call_id === 'call-12-a')
  const parallelIndexB = results.findIndex(entry => entry.tool_call_id === 'call-12-b')
  assert.ok(parallelIndexB < parallelIndexA)
  assert.match(results.find(entry => entry.tool_call_id === 'call-12-a').content, /parallel-a/)
  assert.match(results.find(entry => entry.tool_call_id === 'call-12-b').content, /parallel-b/)

  // The latest record's arguments and complete result survive compaction.
  const latestCall = mappedCalls.find(call => call.id === 'call-79')
  assert.equal(latestCall.name, 'run_code')
  assert.deepEqual(latestCall.arguments, argsFor(79, 'run_code'))
  const latestResult = results.find(entry => entry.tool_call_id === 'call-79')
  assert.match(latestResult.content, /^head-79\n/)
  assert.match(latestResult.content, /tail-79$/)
})

test('a new tool is mapped exactly once after old mixed records', async () => {
  const messages = [...body.messages]
  for (let i = 0; i < 84; i++) messages.push(...pair(i))
  messages.push({ role: 'user', content: 'Read the newest skill only: latest-skill' })
  const input = { ...body, messages }
  const original = structuredClone(messages)
  const mapping = toVeniceRequest(input)
  let unexpectedNetwork = 0
  const chunks = await Array.fromAsync(openaiChunks(input, mapping, reply({
    status: 'continue',
    content: '',
    tool_calls: [{ name: 'skill_read', arguments: { name: 'latest-skill' } }],
  }), undefined, quiet, {
    chat: async () => { unexpectedNetwork++; throw new Error('unexpected external traffic') },
  }))

  assert.equal(unexpectedNetwork, 0)
  assert.deepEqual(messages, original)
  const emitted = chunks.flatMap(chunk => chunk.choices[0].delta.tool_calls ?? [])
  assert.equal(emitted.length, 1)
  assert.equal(emitted[0].function.name, 'skill_read')
  assert.deepEqual(JSON.parse(emitted[0].function.arguments), { name: 'latest-skill' })
  assert.equal(chunks.at(-1).choices[0].finish_reason, 'tool_calls')
})
