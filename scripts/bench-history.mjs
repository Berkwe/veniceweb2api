#!/usr/bin/env node
// Offline comparison on identical bytes. Arguments are trusted project
// checkouts with src/lib/emulate.mjs. No sessions or network access needed.
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'

const paths = process.argv.slice(2)
if (!paths.length) paths.push(fileURLToPath(new URL('../', import.meta.url)))
const sources = await Promise.all(paths.map(dir =>
  import(pathToFileURL(resolve(dir, 'src/lib/emulate.mjs')))))

function literalCases(parse, trailingComma) {
  const chunks = ['\\\\', '\\', '"', '\\"', ',}', ', ]', ', ', ',\n}', '[', '}', '🙂', '\n', 'a', '\\"]', '\t']
  let seed = 101
  const pick = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return chunks[Math.floor(seed / 4294967296 * chunks.length)]
  }
  const result = { exact: 0, missing: 0, altered: 0 }
  for (let i = 0; i < 1000; i++) {
    const code = Array.from({ length: 20 }, pick).join('')
    const arg = JSON.stringify({ code })
    const raw = '{"tool_calls":[{"name":"run_code","arguments":' + arg + (trailingComma ? ',},],}' : '}]}')
    const calls = parse(raw).tool_calls
    if (!calls?.length) result.missing++
    else if (calls.length === 1 && calls[0].function.name === 'run_code' &&
             calls[0].function.arguments === arg) result.exact++
    else result.altered++
  }
  return result
}

const payload = 'a'.repeat(524288) + '🦞'
const input = Buffer.from('data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: payload }) + '\r\n\r\n')
const chunks = []
for (let i = 0; i < input.length; i += 1024) chunks.push(input.subarray(i, i + 1024))
function readOnce(factory) {
  const start = performance.now()
  const reader = factory()
  const frames = []
  for (const chunk of chunks) frames.push(...reader.feed(chunk, false))
  frames.push(...reader.feed(undefined, true))
  const elapsed = performance.now() - start
  assert.equal(frames.length, 1)
  assert.equal(frames[0].delta, payload)
  return elapsed
}

const results = sources.map(({ parseToolReply }, index) => ({
  index,
  valid: literalCases(parseToolReply, false),
  trailingComma: literalCases(parseToolReply, true),
  streamMs: [],
}))
for (let round = 0; round < 16; round++) {
  const order = sources.map((_, i) => i)
  if (round % 2) order.reverse()
  for (const i of order) {
    const ms = readOnce(sources[i].sseReader)
    if (round >= 2) results[i].streamMs.push(ms)
  }
}
for (const r of results) {
  const ordered = r.streamMs.toSorted((a, b) => a - b)
  r.medianMs = (ordered[6] + ordered[7]) / 2
}
console.log(JSON.stringify(results, null, 2))
