import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { TASKS } from '../scripts/stress/tasks.mjs'

test('stress validates all flags before starting any live tasks', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'stress-args-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const entry = fileURLToPath(new URL('../scripts/stress/run.mjs', import.meta.url))
  const run = (...args) => spawnSync(process.execPath, [entry, ...args], {
    cwd: dir, env: { PATH: dir, SystemRoot: process.env.SystemRoot }, encoding: 'utf8',
  })
  const help = run('--help')
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /package-ja/)
  for (const args of [['--only'], ['--only=missing'], ['--base-url='], ['--timeout', '0'],
      ['--parallel=-1'], ['--model=none'], ['--standalone']]) {
    const result = run(...args)
    assert.notEqual(result.status, 0)
    assert.equal(result.stdout, '')
  }
})

test('package stress verification restores the sample and rejects duplicate words', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'stress-package-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const task = TASKS.find(t => t.id === 'package-ja')
  const file = path.join(dir, 'sample.txt')
  const verify = out => task.verify(dir, command => {
    assert.equal(readFileSync(file, 'utf8'), task.files['sample.txt'])
    return command.startsWith('python3') ? { status: 0, out } : { ok: true }
  }, task.files)
  writeFileSync(file, 'changed by agent')
  assert.equal(verify('the 3\nand 2\ncat 2'), null)
  assert.match(verify('the 3\nand 2\nand 2'), /unexpected output/)
})
