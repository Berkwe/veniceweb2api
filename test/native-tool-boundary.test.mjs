import test from 'node:test'
import assert from 'node:assert/strict'
import { collectStream } from '../src/lib/server.mjs'

const encoder = new TextEncoder()
const stream = (events, { close = true } = {}) => {
  let cancelled = false
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')))
      if (close) controller.close()
    },
    cancel() { cancelled = true },
  })
  return { body, wasCancelled: () => cancelled }
}

const native = (n, name, { done = true, add = true } = {}) => [
  ...(add ? [{ type: 'response.output_item.added', output_index: n, item: { type: 'veniceai:tool_call_generation', id: `native-${n}` } }] : []),
  { type: 'veniceai:tool_call_generation.in_progress', item_id: `native-${n}`, detected_tools: [{ type: 'Unrecognized', name }] },
  ...(done ? [{ type: 'response.output_item.done', output_index: n, item: { type: 'veniceai:tool_call_generation', id: `native-${n}`, status: 'completed' } }] : []),
]

const drain = async generator => {
  for (;;) {
    const { value, done } = await generator.next()
    if (done) return value
  }
}

for (const reasoningMode of ['enabled', 'adaptive']) {
  test(`malformed brace text cannot disable the native cutoff in ${reasoningMode}`, async () => {
    const events = [
      { type: 'response.output_item.added', output_index: 99, item: { type: 'message' } },
      { type: 'response.output_text.delta', output_index: 99, delta: '{not-json' },
      ...native(0, 'bash'),
      ...native(1, 'read'),
      ...native(2, 'glob'),
      ...native(3, 'bash'),
    ].flat()
    const source = stream(events, { close: false })
    const state = await drain(collectStream(source.body, {
      emulatedTools: true,
      toolNames: new Set(['read', 'shell']),
      request: { modelId: 'qwen3-coder-480b-a35b-instruct-turbo', reasoningMode },
    }, () => null, { stopServerLoop: true }))
    assert.equal(state.serverLoop, true)
    assert.equal(state.steps.size, 1)
    assert.equal(source.wasCancelled(), true)
  })

  test(`generic external native calls cut early in ${reasoningMode}`, async () => {
    const events = [native(0, 'bash'), native(1, 'read'), native(2, 'glob'), native(3, 'bash')].flat()
    const source = stream(events, { close: false })
    const state = await drain(collectStream(source.body, {
      emulatedTools: true,
      toolNames: new Set(['read', 'shell']),
      request: { modelId: 'qwen3-coder-480b-a35b-instruct-turbo', reasoningMode },
    }, () => null, { stopServerLoop: true }))
    assert.equal(state.serverLoop, true)
    assert.equal(state.steps.size, 1)
    assert.deepEqual([...state.nativeTools], ['bash'])
    assert.equal(source.wasCancelled(), true)
  })
}

test('native in-progress markers are guarded even without output_item.done', async () => {
  const events = [native(0, 'shell', { done: false }), native(1, 'shell', { done: false }), native(2, 'shell', { done: false })].flat()
  const source = stream(events, { close: false })
  const state = await drain(collectStream(source.body, {
    emulatedTools: true,
    toolNames: new Set(['shell']),
    request: { modelId: 'deepseek-v4-1-flash-1214', reasoningMode: 'enabled' },
  }, () => null, { stopServerLoop: true }))
  assert.equal(state.serverLoop, true)
  assert.equal(state.steps.size, 1)
  assert.equal(source.wasCancelled(), true)
})

test('duplicate in-progress and done events count one native step', async () => {
  const events = [
    ...native(0, 'shell'),
    { type: 'veniceai:tool_call_generation.in_progress', item_id: 'native-0', detected_tools: [{ type: 'Unrecognized', name: 'shell' }] },
    ...native(1, 'shell'),
    { type: 'response.output_text.delta', output_index: 2, delta: '{"content":"ok","status":"done","tool_calls":[]}' },
    { type: 'response.completed' },
  ]
  const state = await drain(collectStream(stream(events).body, {
    emulatedTools: true,
    toolNames: new Set(['shell']),
    request: { modelId: 'deepseek-v4-1-flash-1214', reasoningMode: 'enabled' },
  }, () => null, { stopServerLoop: true }))
  assert.equal(state.serverLoop, true)
  assert.equal(state.steps.size, 1)
  assert.equal(state.text, '')
})

const contract = { emulatedTools: true, toolNames: new Set(['read']), request: { reasoningMode: 'enabled' } }
const complete = { type: 'response.completed' }
const delta = (text, rest = {}) => ({ type: 'response.output_text.delta', delta: text, ...rest })
const generation = 'veniceai:tool_call_generation'

test('one anonymous batch is not three native steps; numeric id zero is deduplicated', async () => {
  const batch = { type: generation + '.in_progress', detected_tools: ['read', 'glob', 'other'].map(name => ({ name, type: 'Unrecognized' })) }
  const events = [batch, { ...batch, item_id: 0 }, { ...batch, item_id: 0 }, delta('{"tool_calls":[]}'), complete]
  const state = await drain(collectStream(stream(events).body, contract, () => null, { stopServerLoop: true }))
  assert.equal(state.serverLoop, true)
  assert.equal(state.nativeExternalSteps.size, 1)
  assert.equal(state.steps.size, 1)
})

test('reused and missing indexes cannot swallow real text; item ids disambiguate late native content', async () => {
  const events = [
    { type: 'response.output_item.added', item: { type: generation, id: 'tc-a' } },
    delta('ignore', { item_id: 'tc-a' }), delta('{"content":"'),
    { type: 'response.output_item.added', item: { type: generation, id: 'tc-b' }, output_index: 5 },
    delta('ignore', { output_index: 5 }),
    { type: 'response.output_item.added', item: { type: 'message', id: 'msg' }, output_index: 5 },
    delta('ignore', { item_id: 'tc-b', output_index: 5 }), delta('ok"}', { output_index: 5 }), complete,
  ]
  const state = await drain(collectStream(stream(events).body, contract, () => null))
  assert.equal(state.text, '{"content":"ok"}')
})

test('literal counters span deltas but not channels; native prose is not first text', async () => {
  const stats = {}, timeline = []
  const events = [
    { type: 'response.output_item.added', output_index: 0, item: { type: generation } },
    delta('Tool not found', { output_index: 0 }),
    { type: 'response.output_item.added', output_index: 1, item: { type: 'reasoning' } },
    delta('', { output_index: 1 }), delta('private Too', { output_index: 1 }),
    { type: 'response.reasoning_text.delta', delta: 'l NOT ' },
    { type: 'response.reasoning_summary_text.delta', delta: 'found. Tool not found! Tool' },
    delta(' not found'), delta('Tool not'), delta(' found'),
    { type: 'response.output_item.done', item: { type: 'server_function_call_output', output: { error: 'Tool not found' } } },
    complete,
  ]
  const state = await drain(collectStream(stream(events).body, {
    ...contract, stats, onFirstText: () => timeline.push('text'), onFirstReasoning: () => timeline.push('reasoning'),
  }, () => null))
  assert.deepEqual(timeline, ['reasoning', 'text'])
  assert.equal(stats.reasoningToolNotFound, 2)
  assert.equal(stats.reasoningChars, state.reasoning.length)
  assert.equal(stats.textToolNotFound, 1)
  assert.equal(stats.nativeTextToolNotFound, 1)
  assert.equal(stats.upstreamToolNotFound, 1)
  assert.doesNotMatch(JSON.stringify(stats), /private/)
})
