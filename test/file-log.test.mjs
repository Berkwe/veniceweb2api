import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

test('file logs append across restarts and preserve terminal output', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'agora-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'app.log')
  const run = dest => spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { log, warn, fail } from '${new URL('../src/lib/log.mjs', import.meta.url)}'
     log('hello'); warn('warning'); fail('failure')`], {
    env: { ...process.env, VENICE_WEB_LOG_FILE: dest }, encoding: 'utf8',
  })
  for (const count of [1, 2]) {
    const result = run(file)
    assert.equal(result.status, 0)
    assert.match(result.stdout, /hello/)
    assert.match(result.stderr, /warning.*failure/s)
    assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, count * 3)
  }
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o077, 0)
  const failed = run(dir)
  assert.equal(failed.status, 0)
  assert.match(failed.stderr, /File logging disabled/)
})
