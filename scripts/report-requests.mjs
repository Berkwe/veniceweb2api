#!/usr/bin/env node
// Summarize bounded proxy diagnostics. Output is restricted to counters,
// timings, known model ids and HTTP status codes. No raw lines are printed.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { configDir } from '../src/lib/config.mjs'
import { modelIds } from '../src/lib/models.mjs'

const args = process.argv.slice(2)
const json = args.includes('--json')
const count = args.filter(a => a !== '--json')
const limit = Number(count[0] ?? 1000)
if (count.length > 1 || !Number.isSafeInteger(limit) || limit < 1) {
  console.error('Usage: node scripts/report-requests.mjs [LAST_N] [--json]')
  process.exit(2)
}
let malformed = 0
const records = []
for (const file of ['requests.jsonl.1', 'requests.jsonl']) {
  let content
  try {
    content = readFileSync(path.join(configDir, file), 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') continue
    throw error
  }
  for (const line of content.split('\n')) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line)
      if (Number.isInteger(row?.status) && row.status >= 100 && row.status <= 599) records.push(row)
      else malformed++
    } catch { malformed++ }
  }
}

const recent = records.slice(-limit)
const groups = Object.groupBy(recent, r => modelIds.includes(r.model) ? r.model : 'other')
const durations = (rows, field) => rows.map(r => r[field]).filter(n => Number.isFinite(n) && n >= 0).sort((a, b) => a - b)
const median = v => v.length ? (v[Math.floor((v.length - 1) / 2)] + v[Math.floor(v.length / 2)]) / 2 : null
const summary = Object.entries(groups).map(([model, rows]) => {
  const ok = rows.filter(r => r.status === 200)
  const elapsed = durations(ok, 'elapsedMs')
  const count = field => rows.reduce((total, r) => total + (Number.isSafeInteger(r[field]) ? r[field] : 0), 0)
  return {
    model, requests: rows.length, http200: ok.length,
    medianMs: median(elapsed), p95Ms: elapsed[Math.ceil(elapsed.length * .95) - 1] ?? null,
    firstVisibleMs: median(durations(ok, 'firstVisibleMs')),
    headersMs: median(durations(ok, 'headersMs')),
    firstTextMs: median(durations(ok, 'firstTextMs')),
    firstReasoningMs: median(durations(ok, 'firstReasoningMs')),
    mappedMs: median(durations(ok, 'mappedMs')),
    judgeMs: median(durations(ok, 'judgeMs')),
    judges: count('judges'), judgeFailures: count('judgeFailures'),
    retries: count('retries'), nativeLoops: count('nativeLoops'),
    nativeExternalAttempts: count('nativeExternalAttempts'), nativeExternalSteps: count('nativeExternalSteps'),
    nativeContamination: count('nativeContamination'), reasoningOnly: count('reasoningOnly'),
    reasoningChars: count('reasoningChars'),
    measured: rows.filter(r => Number.isSafeInteger(r.reasoningChars)).length,
    reasoningToolNotFound: count('reasoningToolNotFound'), textToolNotFound: count('textToolNotFound'),
    upstreamToolNotFound: count('upstreamToolNotFound'), nativeTextToolNotFound: count('nativeTextToolNotFound'),
    requestedMax: rows.filter(r => r.requestedEffort === 'max').length,
    requestedHigh: rows.filter(r => r.requestedEffort === 'high').length,
    tools: count('toolCalls'), dropped: count('dropped'), repaired: count('repaired'),
    incomplete: count('incomplete'), truncated: count('truncated'),
    savedToolChars: count('savedToolChars'),
    headerTimeouts: rows.filter(r => r.stage === 'headers' && r.status === 504).length,
    compactions: count('compactions'), caretRewrites: rows.filter(r => r.caretRewrite === true).length,
    protectedCarets: count('protectedCarets'),
    recoveryFailed: rows.filter(r => r.recoveryFailed === true).length,
    unavailable: rows.filter(r => r.stage === 'model_availability').length,
    availability: Object.fromEntries(['credits_required', 'inactive', 'not_listed', 'unknown'].map(code =>
      [code, rows.filter(r => r.stage === 'model_availability' && (r.availability ?? 'unknown') === code).length])),
    status: Object.fromEntries(Object.entries(Object.groupBy(rows, r => r.status)).map(([s, v]) => [s, v.length])),
  }
})
if (json) console.log(JSON.stringify({ requests: recent.length, malformed, summary }, null, 2))
else if (!summary.length) console.log('No request diagnostics yet. start.ps1 enables them by default.')
else {
  console.table(summary.map(({ model, requests, http200, medianMs, p95Ms, headersMs, firstVisibleMs, judgeMs }) =>
    ({ model, requests, http200, medianMs, p95Ms, headersMs, firstVisibleMs, judgeMs })))
  if (summary.some(r => r.measured)) {
    console.table(summary.map(({ model, measured, requestedMax, requestedHigh, reasoningOnly, nativeExternalSteps,
      reasoningToolNotFound, textToolNotFound, upstreamToolNotFound, nativeTextToolNotFound }) =>
      ({ model, measured, requestedMax, requestedHigh, reasoningOnly, nativeExternalSteps,
        reasoningToolNotFound, textToolNotFound, upstreamToolNotFound, nativeTextToolNotFound })))
  }
  if (summary.some(r => r.savedToolChars || r.headerTimeouts)) {
    console.table(summary.map(({ model, savedToolChars, headerTimeouts }) => ({ model, savedToolChars, headerTimeouts })))
  }
  console.table(summary.map(({ model, retries, tools, dropped, repaired, recoveryFailed, compactions, caretRewrites, protectedCarets, unavailable, status }) =>
    ({ model, retries, tools, dropped, repaired, recoveryFailed, compactions, caretRewrites, protectedCarets, unavailable, status: JSON.stringify(status) })))
  if (malformed) console.warn('Skipped malformed diagnostic rows', malformed)
}
