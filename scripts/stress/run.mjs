#!/usr/bin/env node
/**
 * Runs the stress tasks through a real OpenCode session and the proxy.
 *
 *   node scripts/stress/run.mjs [--model venice-web/deepseek-v4-1-flash-1214]
 *                            [--base-url http://127.0.0.1:3457/v1] [--only id,id] [--parallel 2]
 *
 * With --base-url, OpenCode is pointed at that proxy through a temporary config
 * (OPENCODE_CONFIG), so a new build can be measured before it replaces the
 * running service. Needs `opencode` on PATH and python3. Not part of `npm test`:
 * it talks to venice.ai and takes minutes.
 */
import { spawnSync, spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { TASKS } from './tasks.mjs'

const { values } = parseArgs({
  options: {
    model: { type: 'string', default: 'venice-web/deepseek-v4-1-flash-uncensored' },
    'base-url': { type: 'string' },
    only: { type: 'string' },
    parallel: { type: 'string', default: '2' },
    timeout: { type: 'string', default: String(15 * 60 * 1000) },
    help: { type: 'boolean', short: 'h' },
  },
})
if (values.help) {
  console.log('node scripts/stress/run.mjs [--model provider/model] [--base-url URL] [--only id,id] [--parallel N] [--timeout ms]')
  console.log(TASKS.map(task => task.id).join(', '))
  process.exit(0)
}
const { model, 'base-url': baseURL } = values
const only = values.only?.split(',').map(id => id.trim())
const parallel = Number(values.parallel)
const timeoutMs = Number(values.timeout)
if (!/^[^\s/]+\/\S+$/.test(model)) throw new Error('Use --model provider/model')
if (baseURL !== undefined && !baseURL.trim()) throw new Error('--base-url requires a URL')
if (!Number.isSafeInteger(parallel) || parallel < 1 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
  throw new Error('Use positive integers for --parallel and --timeout (up to 2147483647 ms)')
}
if (only?.some(id => !TASKS.some(task => task.id === id))) throw new Error('Unknown task in --only')

const root = mkdtempSync(path.join(tmpdir(), 'venice-web-stress-'))
const env = { ...process.env }
if (baseURL) {
  const config = path.join(root, 'opencode.json')
  const provider = model.split('/')[0]
  const sync = spawnSync(process.execPath, [fileURLToPath(new URL('../../src/sync.mjs', import.meta.url)),
    '--config', config, '--base-url', baseURL], {
    env: { ...env, VENICE_WEB_PROVIDER_ID: provider }, encoding: 'utf8',
  })
  if (sync.status !== 0) throw new Error('Temporary provider configuration failed: ' + sync.stderr)
  env.OPENCODE_CONFIG = config
}

const sh = (command, cwd) => {
  const result = spawnSync('sh', ['-c', command], { cwd, encoding: 'utf8', timeout: 60_000 })
  const out = `${result.stdout ?? ''}${result.stderr ?? ''}`
  return { status: result.status, out, ok: result.status === 0 }
}

function runTask(task) {
  const dir = path.join(root, task.id)
  mkdirSync(dir, { recursive: true })
  for (const [file, content] of Object.entries(task.files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    writeFileSync(path.join(dir, file), content)
  }
  const started = Date.now()
  return new Promise((resolve) => {
    const child = spawn('opencode', ['run', '--auto', '-m', model, '--title', `stress-${task.id}`, task.prompt], {
      cwd: dir,
      // OpenCode takes the project directory from PWD, not from the process cwd
      env: { ...env, PWD: dir },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout.on('data', (data) => (output += data))
    child.stderr.on('data', (data) => (output += data))
    let failed
    child.on('error', error => { failed = error.message })
    const timer = setTimeout(() => { failed = 'OpenCode timed out'; child.kill('SIGTERM') }, timeoutMs)
    child.on('close', (code) => {
      clearTimeout(timer)
      const failure = (() => {
        try {
          if (failed || code !== 0) return failed ?? 'OpenCode exited with ' + code
          return task.verify(dir, sh, task.files)
        } catch (error) {
          return `verify threw: ${error.message}`
        }
      })()
      resolve({ id: task.id, ok: failure === null, failure, code, seconds: Math.round((Date.now() - started) / 1000), dir, tail: output.slice(-400) })
    })
  })
}

const queue = TASKS.filter((task) => !only || only.includes(task.id))
const results = []
await Promise.all(
  Array.from({ length: Math.min(parallel, queue.length) }, async () => {
    while (queue.length) {
      const result = await runTask(queue.shift())
      results.push(result)
      console.log(`${result.ok ? 'PASS' : 'FAIL'} ${result.id} (${result.seconds}s)${result.ok ? '' : ` - ${result.failure}`}`)
    }
  }),
)
const passed = results.filter((result) => result.ok).length
console.log(`\n${passed}/${results.length} tasks verified • work dirs in ${root}`)
process.exitCode = passed === results.length ? 0 : 1
