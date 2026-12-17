import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

for (const shell of ['bash', 'fish']) {
  const skip = process.platform === 'win32' || spawnSync(shell, ['--version']).status !== 0
  test(shell + ' launchers report occupied ports without stopping listeners', { skip, timeout: 15000 }, async (t) => {
    const listener = createServer()
    listener.listen(0, '127.0.0.1')
    await once(listener, 'listening')
    t.after(() => listener.close())
    for (const mode of ['lan', 'local']) {
      const script = '../' + mode + '_start.' + (shell === 'fish' ? 'fish' : 'sh')
      const result = spawnSync(shell, [fileURLToPath(new URL(script, import.meta.url))], {
        cwd: tmpdir(),
        env: { ...process.env, VENICE_WEB_PORT: String(listener.address().port) },
        encoding: 'utf8',
        timeout: 5000,
      })
      assert.equal(result.status, 1, result.stderr)
      assert.match(result.stderr, /already in use/)
      assert.match(result.stderr, mode === 'lan' ? /0\.0\.0\.0/ : /127\.0\.0\.1/)
    }
  })
}
