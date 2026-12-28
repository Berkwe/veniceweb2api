import test from 'node:test'
import assert from 'node:assert/strict'
import { openaiChunks } from '../src/lib/server.mjs'
import { toClassicRequest } from '../src/lib/classic.mjs'
import { judgeModelFor } from '../src/lib/config.mjs'
import { benchmarkEvents } from '../scripts/bench-events.mjs'
import { buildJudgeRequest, inspectCalls, parseToolReply, toVeniceRequest } from '../src/lib/emulate.mjs'

const params = {
  type: 'object', required: ['key'],
  properties: { key: { type: 'string' }, page: { type: 'integer' } },
}
const input = {
  model: 'deepseek-v4-1-flash-1214', messages: [{ role: 'user', content: 'Query records' }],
  tools: [{ type: 'function', function: { name: 'lookup', parameters: params } }],
}
const valid = JSON.stringify({ tool_calls: [{ name: 'lookup', arguments: { key: 'record-33' } }] })
const line = content => JSON.stringify({ kind: 'content', content }) + '\n'
const frame = event => 'data: ' + JSON.stringify(event) + '\n\n'
const delta = text => frame({ type: 'response.output_text.delta', delta: text })
const end = frame({ type: 'response.completed' })
const quiet = { log() {}, warn() {} }
const chunks = (raw, { body = input, classic = true, chat = async () => new Response(line(valid)) } = {}) => {
  const mapping = { ...toVeniceRequest(body), classic }
  return Array.fromAsync(openaiChunks(body, mapping, new Response(raw).body, undefined, quiet, { chat }))
}
const calls = parts => parts.flatMap(c => c.choices[0].delta.tool_calls ?? [])

test('both 4.1 Flash variants keep tool constraints and the complete schema in direct mode', () => {
  for (const model of ['deepseek-v4-1-flash-1214', 'deepseek-v4-1-flash-uncensored']) {
    const mapping = toVeniceRequest({ ...input, model, tool_choice: 'required', parallel_tool_calls: false })
    const prompt = mapping.request.systemPrompt.instructions
    assert.ok(prompt.includes(JSON.stringify(params)))
    assert.match(prompt, /Tool choice: "required"/)
    assert.match(prompt, /at most one tool call/)
    assert.match(prompt, /"status":"continue"/)
    assert.match(prompt, /"status":"done"/)
    assert.equal(mapping.request.modelId, model)
    assert.equal(mapping.request.reasoningMode, 'disabled')
  }
})

test('Flash 4.1 routes check the stopping condition on real results without overriding forced calls', () => {
  const result = JSON.stringify({ tool_result: { content: 'Complete', tool_call_id: 'lookup-1' } })
  for (const model of ['deepseek-v4-1-flash-1214', 'deepseek-v4-1-flash-uncensored', 'deepseek-v4-1-flash-1214-unrestricted']) {
    const messages = [...input.messages, { role: 'tool', content: 'Complete', tool_call_id: 'lookup-1' }]
    const reminder = extra => toVeniceRequest({ ...input, model, messages, ...extra })
      .request.messages.at(-1).content[0].text
    assert.match(reminder({}), /stopping condition/)
    assert.match(reminder({ tool_choice: 'auto' }), /"tool_calls":\[\]/)
    assert.doesNotMatch(reminder({ tool_choice: 'required' }), /stopping condition/)
    assert.doesNotMatch(reminder({ tool_choice: { type: 'function', function: { name: 'lookup' } } }), /stopping condition/)
    assert.doesNotMatch(reminder({ messages: [{ role: 'user', content: result }] }), /stopping condition/)
  }
})

test('the Harness workspace reminder cannot displace the task in the final review', () => {
  const user = text => ({ role: 'user', content: [{ type: 'text', text }] })
  const review = (...messages) => buildJudgeRequest({ messages }, { status: 'done', content: 'ok' }, input.model)
    .messages[0].content[0].text
  const task = user('Return all values ' + '.'.repeat(5000) + ' and their sum')
  const note = user('<system-reminder>\nThe following information describes your current session:\n\nCurrent working directory: ".".\n\nCurrent DSH file policy: workspace-write.\n</system-reminder>')
  const result = { role: 'tool', content: 'done' }
  const reviewed = review(user('stale'), task, note, result)
  assert.match(reviewed, /USER REQUEST:\nReturn all values/)
  assert.match(reviewed, /and their sum\n\n<system-reminder>/)
  assert.match(reviewed, /Current DSH file policy/)
  assert.doesNotMatch(reviewed, /stale/)
  assert.ok(reviewed.length < 3150)
  assert.doesNotMatch(review(task, user('Use the latest input'), result), /Return all values/)
  assert.doesNotMatch(review(task, result, note, result), /Return all values/)
})

test('judge sees both the result header and the final line of a large log', () => {
  const body = { messages: [...input.messages, { role: 'tool', content: 'receipt=RC-34 ' + 'x'.repeat(9000) + ' exit=1' }] }
  const judge = buildJudgeRequest(body, { status: 'done', content: 'RC-34' }, input.model)
  const text = judge.messages[0].content[0].text
  assert.match(text, /receipt=RC-34/)
  assert.match(text, /exit=1/)
  assert.ok(text.length < 1800)
})

test('Flash checks its own work unless the user chooses another judge', () => {
  for (const model of ['deepseek-v4-1-flash-1214', 'deepseek-v4-1-flash-uncensored']) {
    assert.equal(judgeModelFor(model, null), model)
    assert.equal(judgeModelFor(model, ''), model)
    assert.equal(judgeModelFor(model, 'custom-judge'), 'custom-judge')
    const judge = buildJudgeRequest(input, { status: 'done', content: 'OK' }, model)
    assert.equal(judge.modelId, model)
    assert.equal(judge.reasoningMode, 'disabled')
    assert.match(judge.systemPrompt.instructions, /ignored_failure/)
    assert.ok(judge.systemPrompt.instructions.indexOf('ignored_failure') < judge.systemPrompt.instructions.indexOf('missing_result'))
  }
  assert.equal(judgeModelFor('another-model', null), 'qwen3-5-35b-a3b')
})

test('long 1214 input keeps the first, middle and last records and the full user instruction', () => {
  const lines = Array.from({ length: 800 }, (_, i) => 'line ' + i + ' = neutral')
  for (const i of [0, 411, 799]) lines[i] = 'line ' + i + ' = test-' + i
  const content = lines.join('\n') + '\nList the three non-neutral entries.'
  const body = { model: input.model, messages: [{ role: 'user', content }] }
  const classic = toClassicRequest(toVeniceRequest(body).request)
  assert.equal(classic.prompt.length, 1)
  assert.equal(classic.prompt[0].content, content)
  assert.equal(classic.enableLargeContextChat, true)
  assert.match(classic.systemPrompt, /complete input/)
  assert.equal(toVeniceRequest({ ...body, messages: input.messages }).request.systemPrompt.instructions, '')
  assert.equal(toVeniceRequest({ ...body, model: 'deepseek-v4-1-flash-uncensored' }).request.systemPrompt.instructions, '')
  assert.doesNotMatch(toVeniceRequest({ ...body, tools: input.tools }).request.systemPrompt.instructions, /complete input/)
  const requested = toVeniceRequest({ ...body, messages: [{ role: 'system', content: 'Answer as JSON.' }, ...body.messages] })
  assert.equal(toClassicRequest(requested.request).systemPrompt, 'Answer as JSON.')
})

test('identical judge correction does not trigger another judge round', async () => {
  const body = { ...input, messages: [...input.messages, { role: 'tool', content: 'summary' }] }
  const reply = line(JSON.stringify({ content: 'answer', status: 'done', tool_calls: [] }))
  const mapping = { ...toVeniceRequest(body), classic: true }
  let judges = 0, retries = 0
  const parts = await Array.fromAsync(openaiChunks(body, mapping, new Response(reply).body, undefined, quiet, {
    judge: async () => { judges++; return { verdict: 'missing_result' } },
    chat: async () => { retries++; return new Response(reply) },
  }))
  assert.equal(judges, process.env.VENICE_WEB_JUDGE === '0' ? 0 : 1)
  assert.equal(retries, judges)
  assert.equal(parts.at(-1).choices[0].finish_reason, 'stop')
})

test('an echoed envelope does not dispatch an action twice or lose distinct parallel actions', () => {
  const other = valid.replace('record-33', 'record-34')
  const msg = parseToolReply(valid + '\n' + valid + '\n' + other)
  assert.deepEqual(msg.tool_calls.map(c => JSON.parse(c.function.arguments).key), ['record-33', 'record-34'])
  const call = JSON.parse(valid).tool_calls[0]
  assert.equal(parseToolReply(JSON.stringify({ tool_calls: [call, call] })).tool_calls.length, 2)
})

test('an explicit complete answer in auto mode needs one generation across models', async () => {
  const answer = line(JSON.stringify({ content: '274', status: 'done', tool_calls: [] }))
  let retries = 0
  const result = await chunks(answer, { chat: async () => { retries++; return new Response(answer) } })
  assert.equal(retries, 0)
  assert.equal(result.at(-1).choices[0].finish_reason, 'stop')
})

test('three blank envelopes report a failed generation instead of a successful marker', async () => {
  const blank = line(JSON.stringify({ status: 'done', content: '   ', tool_calls: [] }))
  let retries = 0
  await assert.rejects(chunks(blank, { chat: async () => {
    retries++
    return new Response(blank)
  } }), /Empty upstream tool response/)
  assert.equal(retries, 2)
})

test('a classic EOF inside a tool string never turns the prefix into an action', async () => {
  const partial = line(valid.slice(0, valid.indexOf('33')))
  const result = calls(await chunks(partial))
  assert.equal(result.length, 1)
  assert.deepEqual(JSON.parse(result[0].function.arguments), { key: 'record-33' })
  await assert.rejects(chunks(partial, { chat: async () => new Response(partial) }), /incomplete|truncated/i)
})

test('a malformed data frame between deltas cannot silently change arguments', async () => {
  const raw = delta(valid.slice(0, -6)) + 'data: {"type":\n\n' + delta(valid.slice(-5)) + end
  await assert.rejects(chunks(raw, { classic: false }), /malformed/i)
})

test('no prefix of a nested call can dispatch a shortened argument object', () => {
  const args = { key: 'a}b\\', options: { limit: 123, labels: ['alpha', 'beta'] }, priority: true }
  const raw = JSON.stringify({ tool_calls: [{ name: 'lookup', arguments: args }] })
  for (let i = 1; i <= raw.length; i++) {
    const parsed = parseToolReply(raw.slice(0, i))
    if (parsed.tool_calls) assert.deepEqual(JSON.parse(parsed.tool_calls[0].function.arguments), args, 'cut at ' + i)
  }
  assert.equal(parseToolReply(raw).tool_calls.length, 1)
})

test('invalid UTF-8 bytes in a call never reach a tool as a replacement character', async () => {
  for (const [raw, classic] of [[line(valid), true], [delta(valid) + end, false]]) {
    const bytes = Buffer.from(raw)
    bytes[bytes.indexOf('record-33')] = 255
    await assert.rejects(chunks(bytes, { classic }), /encoded|encoding|decode/i)
  }
})

test('a complete final event without a trailing empty line is consumed once', async () => {
  const raw = delta(valid) + end.trimEnd()
  const result = calls(await chunks(raw, { classic: false, chat: async () => { throw Error('unexpected retry') } }))
  assert.equal(result.length, 1)
})

test('the benchmark checks the model and rejects additional frames after DONE', async () => {
  const read = text => Array.fromAsync(benchmarkEvents(new Response(text).body, input.model))
  const chunk = frame({ model: input.model, choices: [] })
  const done = 'data: [DONE]'
  assert.equal((await read(chunk + done)).at(-1).type, 'done')
  await assert.rejects(read(chunk + done + '\n\n' + done), /after/)
  await assert.rejects(read(chunk + done + '\n\n' + chunk), /after/)
  await assert.rejects(read(frame({ model: 'unexpected' })), /Unexpected model/)
})

test('disconnect cancels a pending stream read without waiting for the idle limit', { timeout: 2000 }, async () => {
  const controller = new AbortController()
  const reason = new Error('client disconnected')
  const started = Promise.withResolvers()
  let cancelled = false
  const upstream = new ReadableStream({
    pull() { started.resolve() },
    cancel() { cancelled = true },
  })
  const mapping = { ...toVeniceRequest(input), classic: true, idleMs: 500 }
  const task = Array.fromAsync(openaiChunks(input, mapping, upstream, controller.signal, quiet))
  await started.promise
  controller.abort(reason)
  await assert.rejects(task, error => error === reason)
  assert.equal(cancelled, true)
})

test('strict tool schemas reject invented keys and unsupported literal values', () => {
  const schema = { ...params, additionalProperties: false,
    properties: { ...params.properties, scope: { enum: ['open', 'closed'] }, version: { const: 4 } } }
  const check = args => {
    const parsed = parseToolReply(JSON.stringify({ tool_calls: [{ name: 'lookup', arguments: args }] }))
    inspectCalls(parsed, new Map([['lookup', schema]]))
    return parsed.tool_calls
  }
  assert.equal(check({ key: 'a', scope: 'open', version: 4 }).length, 1)
  assert.equal(check({ key: 'a', archive: true }), null)
  assert.equal(check({ key: 'a', scope: 'none' }), null)
  assert.equal(check({ key: 'a', version: 3 }), null)
})

test('a serial request retries a parallel batch as one complete call', async () => {
  const body = { ...input, parallel_tool_calls: false }
  const pair = line(valid + valid.replace('33', '34'))
  const result = calls(await chunks(pair, { body }))
  assert.equal(result.length, 1)
  assert.equal(result[0].function.arguments, '{"key":"record-33"}')
  await assert.rejects(chunks(pair, { body, chat: async () => new Response(pair) }), /parallel_tool_calls/)
  assert.equal(calls(await chunks(pair)).length, 2)
})

test('wrong argument types are repaired by regeneration, preserving compatible unions', async () => {
  const wrong = line(JSON.stringify({ tool_calls: [{ name: 'lookup', arguments: { key: 33 } }] }))
  assert.equal(calls(await chunks(wrong))[0].function.arguments, '{"key":"record-33"}')
  for (const key of ['foo', null, 33]) {
    const msg = parseToolReply(JSON.stringify({ tool_calls: [{ name: 'lookup', arguments: { key } }] }))
    inspectCalls(msg, new Map([['lookup', { properties: { key: { type: ['integer', 'null', 'string'] } } }]]))
    assert.equal(msg.tool_calls?.length, 1)
  }
})

test('a declared numeric argument without a value cannot be coerced from free text', () => {
  const msg = parseToolReply('{"tool_calls":[{"name":"lookup","arguments":"raw"}]}')
  inspectCalls(msg, new Map([['lookup', { required: ['n'], properties: { n: { type: 'integer' } } }]]))
  assert.equal(msg.tool_calls, null)
})
