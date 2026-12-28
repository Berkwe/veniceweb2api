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
  test(`generic external native calls cut early in ${reasoningMode}`, async () => {
    const events = [native(0, 'bash'), native(1, 'read'), native(2, 'glob'), native(3, 'bash')].flat()
    const source = stream(events, { close: false })
    const state = await drain(collectStream(source.body, {
      emulatedTools: true,
      toolNames: new Set(['read', 'shell']),
      request: { modelId: 'qwen3-coder-480b-a35b-instruct-turbo', reasoningMode },
    }, () => null, { stopServerLoop: true }))
    assert.equal(state.serverLoop, true)
    assert.equal(state.steps.size, 3)
    assert.deepEqual([...state.nativeTools], ['bash', 'read', 'glob'])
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
  assert.equal(state.steps.size, 3)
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
  assert.equal(state.serverLoop, false)
  assert.equal(state.steps.size, 2)
  assert.match(state.text, /status/) 
})
