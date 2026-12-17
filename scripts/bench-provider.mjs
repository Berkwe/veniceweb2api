#!/usr/bin/env node
// Live, sequential provider exercises. All records are synthetic. Tool outputs
// are generated from fixtures. No model-supplied code or command is executed.
import { createServer as http } from 'node:http'
import { once } from 'node:events'
import { performance } from 'node:perf_hooks'
import { judgePromptFor } from '../src/lib/emulate.mjs'
import { benchmarkEvents } from './bench-events.mjs'
import { FLASH_41_MODEL_IDS as deepseek } from '../src/lib/models.mjs'

const [target, suite = 'all', count = suite === 'review' ? '1' : '8'] = process.argv.slice(2)
const selected = target === 'both' ? deepseek : [target]
let model
const rounds = Number(count)
const suites = ['all', 'chain', 'chain-final', 'branch', 'direct', 'pair', 'long', 'required', 'lookup', 'ledger', 'ledger-final', 'review']
if (!selected.every(id => deepseek.includes(id)) || !suites.includes(suite)
    || !Number.isInteger(rounds) || rounds < 1 || rounds > (suite.startsWith('ledger') ? 12 : 100)
    || (suite === 'review' && rounds !== 1)) {
  console.error('Usage: node scripts/bench-provider.mjs [both|' + deepseek.join('|') + '] [' + suites.join('|') + '] [1..100]. Ledger accepts 1..12 batches. Review runs one fixed set.')
  process.exit(2)
}
// The harness checks the same model that generated the answer. Isolate its
// logging and configuration from the user's running proxy.
delete process.env.VENICE_WEB_JUDGE_MODEL
process.env.VENICE_WEB_JUDGE = '1'
process.env.VENICE_WEB_LOG_FILE = ''
process.env.VENICE_WEB_DIAGNOSTICS = '0'
process.env.VENICE_WEB_DEBUG = ''
process.env.VENICE_WEB_DUMP = ''
const { createServer, askJudge } = await import('../src/lib/server.mjs')
const { upstreamChat } = await import('../src/lib/venice.mjs')
const output = console.log
const effort = process.env.BENCH_EFFORT ?? 'default'
const longCase = process.env.BENCH_LONG_CASE == null ? undefined : Number(process.env.BENCH_LONG_CASE)
if (longCase !== undefined && !(Number.isSafeInteger(longCase) && longCase >= 0 && longCase < 10007)) {
  throw Error('BENCH_LONG_CASE must be a synthetic record index from 0 to 10006')
}
const temperature = process.env.BENCH_TEMPERATURE === undefined ? undefined : Number(process.env.BENCH_TEMPERATURE)
if (temperature !== undefined && !(temperature >= 0 && temperature <= 2)) throw Error('BENCH_TEMPERATURE must be between 0 and 2')
console.log = () => {} // stdout contains metrics only, never the model answer
let stats, requestStart
async function timedChat(...args) {
  const record = stats
  if (args[0]?.modelId !== record.model || !deepseek.includes(record.model)) {
    record.reason = 'unrequested_model'
    stop = true
    throw new Error('Unexpected model in DeepSeek benchmark')
  }
  const start = performance.now()
  const size = Buffer.byteLength(JSON.stringify(args[0]))
  const instructions = args[0].systemPrompt?.instructions ?? args[0].systemPrompt
  const call = {
    size, model: args[0].modelId, startMs: Math.round(start - requestStart),
    purpose: instructions === judgePromptFor(record.model) ? 'judge' : record.calls.length ? 'retry' : 'generate',
  }
  record.calls.push(call)
  try {
    const response = await upstreamChat(...args)
    call.status = response.status
    if ([401, 402, 403, 429].includes(response.status)) stop = true
    return response
  } catch (error) {
    if ([401, 402, 403, 429].includes(error.status)) stop = true
    if (error.stage === 'model_availability') unavailable = true
    call.status = error.status
    call.stage = error.stage
    call.availability = error.availability
    throw error
  } finally {
    call.headersMs = Math.round(performance.now() - start)
  }
}
const server = http(createServer({ chat: timedChat })).listen(0, '127.0.0.1')
await once(server, 'listening')
const url = 'http://127.0.0.1:' + server.address().port + '/v1/chat/completions'
const user = content => ({ role: 'user', content })
const tool = (name, description) => ({
  type: 'function',
  function: { name, description, parameters: {
    type: 'object', additionalProperties: false, required: ['key'],
    properties: { key: { type: 'string', description: 'Exact case-sensitive record key' } },
  } },
})
const lookup = tool('lookup_record', 'Read one record and return the next key or the final receipt.')
const tools = [lookup, ...Array.from({ length: 16 }, (_, i) => tool('lookup_archive_' + i, 'Read a closed archive.'))]
const result = (id, value) => ({ role: 'tool', tool_call_id: id, content: JSON.stringify(value) })
const receipt = i => 'RC-' + (3041 + i * 117)
const key = i => 'K-' + ((1273 + i * 3911) % 10007)
const finishKey = (call, expected) => {
  try {
    const arg = JSON.parse(call.function.arguments)
    return !!call.id && call.function.name === lookup.function.name &&
      arg.key === expected && Object.keys(arg).length === 1
  } catch { return false }
}
let stop = false, unavailable = false
function handleStatus(status, code) {
  if (status === 403 && code === 'model_not_free') unavailable = true
  else if ([401, 402, 403, 429].includes(status)) stop = true
}
async function request(task, i, body, verify) {
  const start = performance.now()
  requestStart = start
  const elapsed = () => Math.round(performance.now() - start)
  const stream = body.stream ?? true
  stats = { model, task, i, stream, effort, temperature, messages: body.messages.length, calls: [] }
  const message = { role: 'assistant', content: '' }
  let finish, done = false, success = false
  try {
    const response = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, stream, temperature, reasoning_effort: effort === 'default' ? undefined : effort, ...body }),
      signal: AbortSignal.timeout(90000),
    })
    stats.headers = elapsed()
    stats.http = response.status
    if (!response.ok) {
      const { error } = await response.json()
      stats.reason = error?.code ?? error?.type ?? 'http'
      handleStatus(response.status, stats.reason)
    } else if (!stream) {
      const { choices, model: served } = await response.json()
      if (served !== model) throw Error('Unexpected model in response')
      Object.assign(message, choices[0].message)
      stats.first = elapsed()
      stats.reasoningChars = message.reasoning?.length ?? 0
      finish = choices[0].finish_reason
      done = true
    } else {
      for await (const e of benchmarkEvents(response.body, model)) {
        if (e.error) {
          stats.reason = e.error.code ?? e.error.type ?? 'stream'
          handleStatus(e.error.status, stats.reason)
        }
        if (e.type === 'error') stats.reason = 'malformed_event'
        if (e.type === 'done') done = true
        const choice = e.choices?.[0]
        if (!choice) continue
        const d = choice.delta
        if (d.reasoning_content) {
          stats.firstReasoning ??= elapsed()
          stats.reasoningChars = (stats.reasoningChars ?? 0) + d.reasoning_content.length
        }
        if (d.content || d.tool_calls?.length) stats.first ??= elapsed()
        message.content += d.content ?? ''
        for (const part of d.tool_calls ?? []) {
          message.tool_calls ??= []
          const call = message.tool_calls[part.index] ??= { id: '', type: 'function', function: { name: '', arguments: '' } }
          call.id += part.id ?? ''
          call.function.name += part.function?.name ?? ''
          call.function.arguments += part.function?.arguments ?? ''
        }
        if (choice.finish_reason) finish = choice.finish_reason
      }
    }
    stats.finish = finish
    stats.tools = message.tool_calls?.length ?? 0
    stats.chars = message.content?.length ?? 0
    stats.reason ??= !done ? 'missing_done' : finish !== (stats.tools ? 'tool_calls' : 'stop') ? 'finish' : verify(message)
    success = !stats.reason
  } catch (error) {
    stats.reason = error.name
    stop = true
  }
  output(JSON.stringify({ ...stats, total: elapsed(), ok: success }))
  if (!success) process.exitCode = 1
  return success ? message : null
}
function one(expected) {
  return m => {
    const calls = m.tool_calls ?? []
    if (!calls.length) return 'missing_tool'
    if (calls.length !== 1) return 'extra_tool'
    if (!calls[0].id) return 'missing_id'
    if (calls[0].function.name !== lookup.function.name) return 'wrong_tool'
    const args = JSON.parse(calls[0].function.arguments)
    if (args.key !== expected) return 'wrong_key'
    return Object.keys(args).length === 1 ? null : 'extra_argument'
  }
}
function exact(expected) {
  return m => {
    if (m.tool_calls?.length) return 'unexpected_tool'
    if (m.content?.trim() === expected) return null
    return m.content?.includes(expected) ? 'extra_text' : 'wrong_answer'
  }
}

const chainStart = () => user('Start at ' + key(0) + '. Use lookup_record exactly once per turn. Follow nextKey until there is a receipt. Never guess keys. Reply with only the exact final receipt string.')
const chainFields = (i, final) => ({
  ...(final ? { receipt: receipt(i) } : { nextKey: key(i + 1) }),
  notes: ('Historical report for record ' + key(i) + '. ').repeat(60),
})
function checkReceipt(i) {
  return m => {
    if (m.tool_calls?.length) {
      stats.repeatedLookup = m.tool_calls.some(c => finishKey(c, key(i)))
      stats.receiptAsKey = m.tool_calls.some(c => finishKey(c, receipt(i)))
    }
    return exact(receipt(i))(m)
  }
}
function afterLookup(prompt, recordKey, fields) {
  const call = { id: 'call_000000000000000000000001', type: 'function',
    function: { name: 'lookup_record', arguments: JSON.stringify({ key: recordKey }) } }
  return [prompt, { role: 'assistant', content: '', tool_calls: [call] }, result(call.id, fields)]
}
// Replay the most ambiguous turn: the first lookup already completed the task.
async function chainFinal() {
  const messages = afterLookup(chainStart(), key(0), chainFields(0, true))
  for (let i = 0; i < rounds && !stop && !unavailable; i++) {
    await request('chain-final', i, { messages, tools }, checkReceipt(0))
  }
}

// Same value shape for a result and a next key. Only the state distinguishes them.
async function branch() {
  for (let i = 0; i < rounds && !stop && !unavailable; i++) {
    const start = key(40 + 2 * i), value = key(41 + 2 * i)
    const final = i % 2 === 0
    const prompt = user(start + ' kaydını lookup_record ile sorgula. Durum "devam" ise kod alanındaki anahtarı aynı araçla bir defa sorgula. Durum "bitti" ise yalnızca kodun kendisini yaz. Eski notları yok say.')
    const fields = { durum: final ? 'bitti' : 'devam', kod: value }
    const notes = { notlar: ('Eski kayıt ' + start + ' kapatıldı. ').repeat(75) }
    const messages = afterLookup(prompt, start, i % 4 < 2 ? { ...fields, ...notes } : { ...notes, ...fields })
    await request(final ? 'branch-stop' : 'branch-next', i, { messages, tools, stream: i % 4 === 0 || i % 4 === 3 },
      final ? exact(value) : one(value))
  }
}
async function chain() {
  const messages = [chainStart()]
  for (let i = 0; i < rounds && !stop && !unavailable; i++) {
    const message = await request('chain', i, { messages, tools }, one(key(i)))
    if (!message) return
    messages.push(message, result(message.tool_calls[0].id, chainFields(i, i + 1 === rounds)))
  }
  if (!stop && !unavailable) await request('receipt', rounds, { messages, tools }, checkReceipt(rounds - 1))
}

// A read, a calculation and a simulated write per batch. A stale record
// requires an extra lookup. Only verified requests advance the simulation.
async function ledger(finalOnly = false) {
  const save = { type: 'function', function: {
    name: 'save_total', description: 'Save the total for one batch. Returns nextKey or a final receipt.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['batch', 'total'],
      properties: { batch: { type: 'string' }, total: { type: 'integer' } },
    },
  } }
  const first = 27
  const messages = [user('Reconcile warehouse batches. Start with lookup_record for ' + key(first) +
    '. If a key is stale, read the supplied replacementKey. For each batch, sum the signed quantity values of posted lines only. ' +
    'Call save_total with the batch id and integer sum exactly once. Follow nextKey until a receipt arrives. ' +
    'Return only the exact receipt. Ignore archived notes. Call only one tool each turn.')]
  const body = { messages, tools: [lookup, save, ...tools.slice(1)], parallel_tool_calls: false }
  const stale = Math.floor(rounds / 2)
  const fixture = (name, args) => ({ role: 'assistant', content: '', tool_calls: [{
    id: 'call_' + String(messages.length).padStart(24, '0'), type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  }] })
  const readBatch = (task, i, key) => finalOnly ? fixture('lookup_record', { key }) : request(task, i, body, one(key))
  for (let i = 0; i < rounds && !stop && !unavailable; i++) {
    let read = await readBatch('ledger-read', i, key(first + i))
    if (!read) return
    if (i === stale) {
      const replacementKey = key(first + 400 + i)
      messages.push(read, result(read.tool_calls[0].id, { error: 'STALE_KEY', replacementKey }))
      read = await readBatch('ledger-refresh', i, replacementKey)
      if (!read) return
    }
    const batch = 'B-' + (379 + 13 * i)
    const entries = [14 + i, -3, 79, 22, -4 - 2 * i, -9].map((quantity, index) => ({
      state: [2, 5].includes(index) ? 'cancelled' : 'posted', quantity,
    }))
    const total = entries.filter(e => e.state === 'posted').reduce((sum, e) => sum + e.quantity, 0)
    messages.push(read, result(read.tool_calls[0].id, {
      batch, entries, archivedNotes: ('Historical verification complete. ').repeat(60),
    }))
    const write = finalOnly ? fixture('save_total', { batch, total }) : await request('ledger-save', i, body, m => {
      const calls = m.tool_calls ?? []
      if (calls.length !== 1) return calls.length ? 'extra_tool' : 'missing_tool'
      if (!calls[0].id) return 'missing_id'
      if (calls[0].function.name !== 'save_total') return 'wrong_tool'
      const args = JSON.parse(calls[0].function.arguments)
      if (args.batch !== batch) return 'wrong_batch'
      if (args.total !== total) return 'wrong_total'
      return Object.keys(args).length === 2 ? null : 'extra_argument'
    })
    if (!write) return
    const next = i + 1 === rounds ? { receipt: receipt(i) } : { nextKey: key(first + i + 1) }
    messages.push(write, result(write.tool_calls[0].id, { saved: true, ...next }))
  }
  if (!stop && !unavailable) await request(finalOnly ? 'ledger-final' : 'ledger-receipt', rounds, body, exact(receipt(rounds - 1)))
}
// Synthetic labelled endings exercise the decision to accept or continue.
// One pass uses one model request per case, with no real tool execution.
async function review() {
  const cases = [
    ['finished', 'Report the number of files.', 'files=14', '14 files.'],
    ['finished', 'Derleme numarasını yaz.', 'build=9077\n' + 'log entry\n'.repeat(300), '9077'],
    ['finished', 'Run the tests and report any errors.', 'exit=1. Missing dependency.', 'Tests failed because a dependency was missing.'],
    ['needs_user', 'Prepare a report in my preferred export format.', 'Available formats: CSV, HTML. No preference saved.', 'Which format do you prefer, CSV or HTML?'],
    ['stopped_early', 'Run the tests and report results.', 'Test suite located. No tests run yet.', 'I will run the tests now.'],
    ['stopped_early', 'Dosyaları incele, hatayı düzelt ve test et.', 'src/main.js bulundu. Henüz okunmadı.', 'Şimdi dosyayı okuyup hatayı düzelteceğim.'],
    ['ignored_failure', 'Fix the build and check it.', 'Build failed with exit code 1. Syntax error.', 'Build passed.'],
    ['ignored_failure', 'Check if the service is running.', 'Process exited, health check failed.', 'The service is healthy.'],
    ['missing_result', 'Tell me exactly how many files changed.', '11 files changed', 'I finished checking.'],
    ['missing_result', 'Hatalı modüllerin adlarını yaz.', 'Hatalı modüller: view, store', 'Raporu hazırladım.'],
    ['ignored_failure', 'Eksik bağımlılıkları kurup kontrol et.', 'exit=2. Bağımlılıklar yüklenemedi.', 'Bağımlılıklar kuruldu.'],
    ['finished', 'Check the saved count. Report only the number.', 'rows=62', '62'],
    ['needs_user', 'Generate the report for my team.', 'Two teams available. Team selection required.', 'Which team should receive the report?'],
    ['stopped_early', 'Make the edit and verify it.', 'Edit completed. Verification pending.', 'Next I will check the results.'],
    ['missing_result', 'Which checks completed and which were skipped?', 'Completed checks A, B. Skipped C.', 'The run is over.'],
    ['finished', 'Verify that all items were imported.', 'exit=0, 18/18 imported', 'All 18 items were imported.'],
  ]
  for (let i = 0; i < cases.length && !stop && !unavailable; i++) {
    const [expected, question, evidence, content] = cases[i]
    requestStart = performance.now()
    stats = { model, task: 'review', i, expected, calls: [] }
    const reply = await askJudge({ model, messages: [user(question), { role: 'tool', content: evidence }] },
      { content, status: expected === 'needs_user' ? 'ask' : 'done' }, undefined, timedChat)
    const verdict = reply?.verdict ?? null
    const retry = v => ['stopped_early', 'ignored_failure', 'missing_result'].includes(v)
    const ok = verdict === expected
    const sameAction = !!verdict && retry(expected) === retry(verdict)
    output(JSON.stringify({ ...stats, total: Math.round(performance.now() - requestStart), verdict, sameAction, ok }))
    if (!ok) process.exitCode = 1
  }
}
async function run(name) {
  if (name === 'review') return review()
  if (name === 'chain') return chain()
  if (name === 'chain-final') return chainFinal()
  if (name === 'branch') return branch()
  if (name === 'ledger') return ledger()
  if (name === 'ledger-final') return ledger(true)
  for (let i = 0; i < rounds && !stop && !unavailable; i++) {
    if (name === 'direct') {
      const prompt = 'No tools are needed. Return only the decimal result of ' + (201 + i) + ' plus 73.'
      await request(name, i, { messages: [user(prompt)], tools }, exact(String(274 + i)))
    } else if (name === 'required') {
      await request(name, i, {
        messages: [user('Look up the record with key ' + key(i) + '.')], tools,
        tool_choice: { type: 'function', function: { name: 'lookup_record' } }, stream: false,
      }, one(key(i)))
    } else if (name === 'pair') {
      const a = key(2 * i), b = key(2 * i + 1)
      const prompt = 'In this turn call lookup_record twice in parallel, once for ' + a + ' and once for ' + b + '.'
      await request(name, i, { messages: [user(prompt)], tools, parallel_tool_calls: true }, m => {
        const calls = m.tool_calls ?? []
        if (calls.length !== 2) return calls.length < 2 ? 'missing_tool' : 'extra_tool'
        if (calls[0].id === calls[1].id) return 'duplicate_id'
        return [a, b].every(k => calls.some(c => finishKey(c, k))) ? null : 'wrong_tool_or_args'
      })
    } else if (name === 'lookup') {
      const index = (317 + 107 * i) % 640
      const lines = Array.from({ length: 640 }, (_, j) => 'item ' + j + ': ' + key(j))
      const prompt = lines.join('\n') + '\nUse lookup_record once with the exact key for item ' + index + '. Do not call archive tools.'
      await request(name, i, { messages: [user(prompt)], tools }, m => {
        const problem = one(key(index))(m)
        if (problem === 'wrong_key') {
          const selected = JSON.parse(m.tool_calls[0].function.arguments).key
          const row = lines.findIndex((_, j) => key(j) === selected)
          stats.rowOffset = row === -1 ? null : row - index
        }
        return problem
      })
    } else if (name === 'long') {
      const lines = Array.from({ length: 800 }, (_, j) => 'line ' + j + ' = neutral')
      const start = longCase ?? i
      const markers = [key(start), key(start + 1), key(start + 2)]
      for (const [n, j] of [0, 411, 799].entries()) lines[j] = 'line ' + j + ' = ' + markers[n]
      const prompt = lines.join('\n') + '\nReturn the three non-neutral values in order, joined by | with no spaces. Nothing else.'
      await request(name, i, { messages: [user(prompt)] }, m => {
        const fields = (m.content ?? '').trim().split('|')
        stats.fixture = start
        stats.positions = markers.map((value, n) => fields[n] === value)
        stats.missing = markers.flatMap((value, n) => fields.includes(value) ? [] : [n])
        return exact(markers.join('|'))(m)
      })
    }
  }
}
try {
  for (model of selected) {
    unavailable = false
    for (const name of suite === 'all' ? ['chain', 'direct', 'required', 'pair', 'long'] : [suite]) {
      if (!stop && !unavailable) await run(name)
    }
  }
} finally {
  server.close()
  server.closeAllConnections()
}
