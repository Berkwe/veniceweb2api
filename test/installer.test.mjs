import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseConfig } from '../src/lib/opencode-config.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const sh = process.platform === 'win32' ? path.join(process.env.ProgramFiles || 'C:/Program Files', 'Git/bin/sh.exe') : 'sh'

test('POSIX installer respects existing JSONC and remote settings across upgrades', {
  skip: process.platform === 'win32' && !existsSync(sh),
  timeout: 30_000,
}, t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'venice install '))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  const installed = path.join(dir, 'installed')
  const config = path.join(dir, 'opencode', 'opencode.jsonc')
  mkdirSync(path.dirname(config))
  const before = '{// keep this comment\n"model":"existing/one",}'
  writeFileSync(config, before)
  const env = {
    ...process.env,
    HOME: dir,
    XDG_CONFIG_HOME: dir,
    VENICE_WEB_INSTALL_DIR: installed,
    VENICE_WEB_CONFIG_DIR: path.join(dir, 'private'),
    VENICE_WEB_PROVIDER_ID: 'test-provider',
    VENICE_WEB_PORT: '9991',
  }
  delete env.OPENCODE_CONFIG
  const install = (...args) => {
    const result = spawnSync(sh, ['install.sh', '--no-service', ...args], { cwd: root, env, encoding: 'utf8', timeout: 10_000 })
    assert.equal(result.status, 0, result.stderr || result.stdout)
  }
  const endpoint = 'https://example.invalid/user/v1/'
  const read = () => readFileSync(config, 'utf8')
  install('--no-sync')
  assert.equal(read(), before)
  install('--base-url', endpoint)
  for (const file of ['src/proxy.mjs', 'scripts/report-requests.mjs', 'test/smoke.mjs', 'local_start.fish']) {
    assert.ok(existsSync(path.join(installed, file)), file)
  }
  install()
  assert.equal(existsSync(path.join(dir, 'opencode', 'opencode.json')), false)
  assert.match(read(), /keep this comment/)
  assert.equal(parseConfig(read()).model, 'existing/one')
  assert.equal(parseConfig(read()).providers['test-provider'].settings.baseURL, endpoint)
  install('--base-url=http://127.0.0.1:9991/v1', '--default')
  assert.match(parseConfig(read()).model, /^test-provider\//)
  assert.equal(parseConfig(read()).providers['test-provider'].settings.baseURL, 'http://127.0.0.1:9991/v1')
})
