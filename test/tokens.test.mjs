import test from 'node:test'
import assert from 'node:assert/strict'
import { crc32, deflateSync } from 'node:zlib'
import { UNKNOWN_IMAGE_TOKENS, countTokens, imageDimensions, imageTokens, mappedPromptTokens, toVeniceRequest } from '../src/lib/emulate.mjs'

// Fixtures adapted from CanArslanDev c523720 (MIT). Exercise the actual mapped request.
function promptTokens(messages) {
  const { request, images } = toVeniceRequest({ model: 'deepseek-v4-1-flash-1214', messages })
  return mappedPromptTokens(request, images)
}

function chunk(type, data) {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'latin1')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'latin1'), data])) >>> 0)
  return Buffer.concat([head, data, crc])
}

/** A solid-colour RGB PNG; `metadata` adds a tEXt chunk of that many bytes. */
function png(width, height, metadata = 0) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr.set([8, 2, 0, 0, 0], 8)
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x7f)])
  const pixels = deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    ...(metadata ? [chunk('tEXt', Buffer.concat([Buffer.from('Comment\0', 'latin1'), Buffer.alloc(metadata, 0x41)]))] : []),
    chunk('IDAT', pixels),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const dataUrl = (bytes, type = 'image/png') => `data:${type};base64,${bytes.toString('base64')}`
const withImage = (bytes) => [{ role: 'user', content: [{ type: 'text', text: 'describe it' }, { type: 'image_url', image_url: { url: dataUrl(bytes) } }] }]

test('two PNGs with the same pixels and different metadata cost the same tokens', () => {
  const plain = png(800, 600)
  const tagged = png(800, 600, 200_000)
  assert.ok(tagged.length > plain.length + 190_000)
  assert.deepEqual(imageDimensions(plain), imageDimensions(tagged))
  assert.equal(promptTokens(withImage(plain)), promptTokens(withImage(tagged)))
  // and the image is far below what its base64 would count as text
  assert.ok(promptTokens(withImage(tagged)) < countTokens(dataUrl(tagged)) / 50)
})

test('image tokens follow the pixel size', () => {
  assert.equal(imageTokens(png(512, 512)), 85 + 170) // one tile
  assert.equal(imageTokens(png(1024, 1024)), 85 + 170 * 4) // short side to 768: 2x2 tiles
  assert.equal(imageTokens(png(4000, 1000)), 85 + 170 * 4) // fit in 2048: 2048x512, 4x1 tiles
  assert.equal(imageTokens(Buffer.from('not an image')), UNKNOWN_IMAGE_TOKENS)
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0x02, 0x58, 0x03, 0x20, 3, 0, 0, 0])
  assert.deepEqual(imageDimensions(jpeg), { width: 800, height: 600 })
  const gif = Buffer.from('GIF89a\x20\x03\x58\x02', 'latin1')
  assert.deepEqual(imageDimensions(gif), { width: 800, height: 600 })
})

test('WebP dimensions and malformed buffers are bounded', () => {
  const b = Buffer.alloc(30)
  b.write('RIFF', 0)
  b.write('WEBPVP8X', 8)
  b.writeUIntLE(1279, 24, 3)
  b.writeUIntLE(719, 27, 3)
  assert.deepEqual(imageDimensions(b), { width: 1280, height: 720 })
  for (const type of ['VP8X', 'VP8 ', 'VP8L']) {
    b.write(type, 12)
    for (let end = 0; end < b.length; end++) assert.ok(Number.isFinite(imageTokens(b.subarray(0, end))))
  }
})

test('the effective prompt counts tools and one copy of the newest image only', () => {
  const turns = withImage(png(512, 512))
  const plain = [{ role: 'user', content: 'describe it' }]
  assert.equal(promptTokens(turns) - promptTokens(plain), 255)
  turns[0].content.push(turns[0].content[1])
  assert.equal(promptTokens(turns) - promptTokens(plain), 255)
  const old = [...turns, ...plain]
  assert.equal(promptTokens(old), promptTokens([{ role: 'user', content: 'describe it\n[image]\n[image]' }, ...plain]))
  const tools = [{ type: 'function', function: { name: 'read', description: 'a'.repeat(1000) } }]
  const { request } = toVeniceRequest({ model: 'deepseek-v4-1-flash-1214', messages: plain, tools })
  assert.ok(mappedPromptTokens(request) > 250)
})
