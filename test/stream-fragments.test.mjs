import test from 'node:test'
import assert from 'node:assert/strict'
import { classicReader, mergeRuns } from '../src/lib/classic.mjs'
import { sseReader } from '../src/lib/emulate.mjs'

function bytes(text) {
  return Array.from(Buffer.from(text), byte => Uint8Array.of(byte))
}

function feed(reader, chunks, tail) {
  return chunks.flatMap(chunk => reader.feed(chunk, false)).concat(reader.feed(tail, true))
}

test('SSE handles split CRLF, empty chunks, lone CR, multi-line data and unframed EOF', () => {
  const raw = ': status\r\nevent: test\r\ndata: {"key":\r\ndata: "ç🦞"}\r\n\r\n' +
    'data: {"type":"B"}\r\rdata: {"type":"C"}\n\n' +
    'event: D\rdata: {"delta":"ok"}'
  const expected = [{ type: 'test', key: 'ç🦞' }, { type: 'B' }, { type: 'C' }, { type: 'D', delta: 'ok' }]
  const all = Buffer.from(raw)
  for (let i = 0; i <= all.length; i++) {
    assert.deepEqual(feed(sseReader(), [all.subarray(0, i), Buffer.alloc(0)], all.subarray(i)), expected)
  }
  assert.deepEqual(feed(sseReader(), bytes(raw)), expected)
  assert.deepEqual(feed(sseReader(), bytes('data: [DONE]\r\r')), [{ type: 'done' }])
})

test('large fragments preserve strict UTF-8, partial records and all text on both routes', () => {
  const text = 'Äç🦞'.repeat(16000)
  const value = { type: 'response.output_text.delta', output_index: 0, delta: text }
  for (const [factory, raw, expected] of [
    [sseReader, 'data: ' + JSON.stringify(value) + '\n\n', [value]],
    [classicReader, JSON.stringify({ kind: 'content', content: text }) + '\r\n', [value, { type: 'response.completed' }]],
  ]) {
    const data = Buffer.from(raw)
    const chunks = []
    for (let i = 0; i < data.length; i += 29) chunks.push(data.subarray(i, i + 29))
    assert.deepEqual(feed(factory(), chunks), expected)
    assert.throws(() => feed(factory(), [Buffer.from([0xf0, 0x9f])]), TypeError)
  }
})

test('parallel result runs preserve files, empty turns, images, order and the original input', () => {
  const before = Object.freeze({ role: 'assistant', content: 'one', extra: 1 })
  const boundary = Object.freeze({ role: 'user', content: 'document', isFile: true })
  const bulk = Array.from({ length: 512 }, (_, i) => Object.freeze({
    role: 'user', content: i % 4 ? String(i) : '', ...(i % 16 ? {} : { imagePath: [String(i)] }),
  }))
  const input = Object.freeze([before, ...bulk, boundary, ...bulk])
  const merged = mergeRuns(input)
  const group = { role: 'user', content: bulk.map(m => m.content).filter(Boolean).join('\n\n'),
    imagePath: bulk.flatMap(m => m.imagePath ?? []) }
  assert.deepEqual(merged, [before, group, boundary, group])
  assert.equal(merged[0], before)
  assert.equal(merged[2], boundary)
})
