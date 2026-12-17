/**
 * Tiny logger. Requests are logged in a compact, greppable form so users can
 * see exactly which tools the model asked for, and when a retry kicked in.
 */
import { appendFileSync, createWriteStream, mkdirSync, statSync, renameSync } from 'node:fs'
import { format } from 'node:util'
import path from 'node:path'
import { configDir, debug } from './config.mjs'

const stamp = () => new Date().toISOString()

const logFile = process.env.VENICE_WEB_LOG_FILE
let output

function record(method, parts) {
  const time = stamp()
  console[method](time, ...parts)
  if (!logFile || output === null) return
  if (!output) {
    output = createWriteStream(logFile, { flags: 'a', mode: 0o600 })
    output.on('error', error => {
      output = null
      console.warn(stamp(), 'File logging disabled:', error.message)
    })
  }
  output.write(format(time, ...parts) + '\n')
}

export function log(...parts) {
  record('log', parts)
}

export function warn(...parts) {
  record('warn', parts)
}

export function fail(...parts) {
  record('error', parts)
}

/** Full raw model output, only when VENICE_WEB_DEBUG=1. */
export function debugRaw(label, text) {
  if (!debug) return
  try {
    appendFileSync(path.join(configDir, 'debug.log'), `\n===== ${stamp()} ${label}\n${text}\n`)
  } catch {
    /* logging must never break a request */
  }
}

export const preview = (value, length = 140) => JSON.stringify(String(value ?? '').slice(0, length))

// Bounded diagnostics for the Windows launcher. Only the structured fields
// assembled by handleChat belong here, never raw console lines or exceptions.
export function diagnostic(stats) {
  if (process.env.VENICE_WEB_DIAGNOSTICS !== '1') return
  try {
    const file = path.join(configDir, 'requests.jsonl')
    const size = statSync(file, { throwIfNoEntry: false })?.size
    if (size == null) mkdirSync(configDir, { recursive: true, mode: 0o700 })
    if (size >= 5 * 1024 * 1024) renameSync(file, file + '.1')
    appendFileSync(file, JSON.stringify({ time: stamp(), ...stats }) + '\n', { mode: 0o600 })
  } catch (error) {
    console.warn(stamp(), 'Request diagnostics unavailable', error.code)
  }
}
