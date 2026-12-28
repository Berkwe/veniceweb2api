import test from 'node:test'
import assert from 'node:assert/strict'
import { openaiChunks } from '../src/lib/server.mjs'
import { toVeniceRequest } from '../src/lib/emulate.mjs'

const encoder = new TextEncoder()
const response = events => new Response(new ReadableStream({
  start(controller) {
    controller.enqueue(encoder.encode(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')))
    controller.close()
  },
})).body
const drain = generator => Array.fromAsync(generator)
const quiet = { log() {}, warn() {} }

const events = [
  { type: 'response.reasoning_text.delta', delta: 'think-1' },
  { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
  { type: 'response.output_text.delta', output_index: 0, delta: 'hel' },
  { type: 'response.reasoning_text.delta', delta: 'think-2' },
  { type: 'response.output_text.delta', output_index: 0, delta: 'lo' },
  { type: 'response.completed' },
]

test('direct stream forwards reasoning and content deltas exactly once in order', async () => {
  const body = { model: 'deepseek-v4-1-flash-1214', messages: [{ role: 'user', content: 'hello' }] }
  const mapping = { ...toVeniceRequest(body), classic: false, emulatedTools: false }
  const chunks = await drain(openaiChunks(body, mapping, response(events), undefined, quiet))
  const deltas = chunks.flatMap(part => {
    const delta = part.choices[0].delta
    return [
      ...(delta.reasoning_content ? [{ kind: 'reasoning', text: delta.reasoning_content }] : []),
      ...(delta.content ? [{ kind: 'content', text: delta.content }] : []),
      ...(part.choices[0].finish_reason ? [{ kind: 'finish', text: part.choices[0].finish_reason }] : []),
    ]
  })
  assert.deepEqual(deltas, [
    { kind: 'reasoning', text: 'think-1' },
    { kind: 'content', text: 'hel' },
    { kind: 'reasoning', text: 'think-2' },
    { kind: 'content', text: 'lo' },
    { kind: 'finish', text: 'stop' },
  ])
})

test('emulated stream buffers envelope fragments and emits only committed content', async () => {
  const body = {
    model: 'deepseek-v4-1-flash-1214',
    messages: [{ role: 'user', content: 'say hello' }],
    tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: {} } } }],
  }
  const mapping = { ...toVeniceRequest(body), classic: false }
  const parts = await drain(openaiChunks(body, mapping, response([
    { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
    { type: 'response.output_text.delta', output_index: 0, delta: '{"content":"hel' },
    { type: 'response.output_text.delta', output_index: 0, delta: 'lo","status":"done","tool_' },
    { type: 'response.output_text.delta', output_index: 0, delta: 'calls":[]}' },
    { type: 'response.completed' },
  ]), undefined, quiet))
  const visible = parts.map(part => part.choices[0].delta.content ?? '').join('')
  assert.equal(visible, 'hello')
  assert.equal(parts.filter(part => JSON.stringify(part).includes('"tool_calls"')).length, 0)
  assert.equal(parts.at(-1).choices[0].finish_reason, 'stop')
})
