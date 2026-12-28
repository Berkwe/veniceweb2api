import test from 'node:test'
import assert from 'node:assert/strict'
import { toVeniceRequest } from '../src/lib/emulate.mjs'

const body = {
  model: 'deepseek-v4-1-flash-1214',
  tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }],
  messages: [{ role: 'system', content: 'Preserve the policy.' }, { role: 'user', content: 'Inspect the project.' }],
}

const pair = (i, role = 'read') => [
  { role: 'assistant', content: i % 3 ? '' : `note-${i}`, tool_calls: [{ id: `call-${i}`, type: 'function', function: { name: role, arguments: JSON.stringify({ path: `file-${i}.txt` }) } }] },
  { role: 'tool', tool_call_id: `call-${i}`, content: `head-${i}\n${'x'.repeat(2400)}\ntail-${i}` },
]

test('mixed tool history stays deterministic and preserves latest context', () => {
  const messages = [...body.messages]
  for (let i = 0; i < 80; i++) messages.push(...pair(i, i % 4 === 0 ? 'read' : 'read'))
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
})
