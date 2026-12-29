import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { toClassicRequest, hasRewrittenCaret, protectNumericCarets, restoreNumericCarets } from '../src/lib/classic.mjs'
import { toVeniceRequest, withRetryReminder } from '../src/lib/emulate.mjs'
import { routeForRequest } from '../src/lib/server.mjs'
import { DEFAULT_MODEL } from '../src/lib/models.mjs'

const flash = 'deepseek-v4-1-flash-1214'
const data = (mime, value) => 'data:' + mime + ';base64,' + Buffer.from(value).toString('base64')
const question = { type: 'text', text: 'Explain the document.' }
const map = (model, ...parts) => toVeniceRequest({ model, messages: [{ role: 'user', content: [question, ...parts] }] })

test('UTF-8 text attachments are included once on both routes and on retry', () => {
  for (const model of [flash, DEFAULT_MODEL]) {
    const { request } = map(model,
      { type: 'file', file: { filename: 'one.csv', file_data: data('text/csv;charset=UTF-8', '\uFEFFalan,çağrı') } },
      { type: 'input_file', filename: 'two.json', file_data: data('application/json', '{"n":24}') },
    )
    assert.equal(request.messages[0].role, 'user')
    assert.equal(request.systemPrompt.instructions, '')
    const text = request.messages[0].content[0].text
    assert.match(text, /Explain the document\..*one\.csv.*alan,çağrı.*two\.json.*"n":24/s)
    assert.doesNotMatch(text, /base64|\uFEFF/)
    const retry = toClassicRequest(withRetryReminder(request, 'retry'))
    assert.equal(retry.prompt.length, 1)
    assert.ok(retry.prompt[0].content.startsWith(text))
    assert.equal(retry.prompt[0].content.split('one.csv').length, 2)
  }
})

test('unsupported, remote, truncated and non-UTF-8 files are explicit client errors', () => {
  for (const file_data of [undefined, 'https://example.invalid/report', data('application/pdf', 'binary'),
    'data:text/plain;base64,ab?', data('text/plain', [255])]) {
    assert.throws(() => map(flash, { type: 'file', file: { file_data } }), error => error.status === 400)
  }
})

test('classic citation marker is distinct from normal regex anchors', () => {
  assert.ok(hasRewrittenCaret('^1^[0-9]'))
  assert.ok(hasRewrittenCaret('^42^ [a-z]'))
  assert.ok(!hasRewrittenCaret('^4[0-9]'))
})

test('numeric caret protection is local to a single outgoing request and avoids marker collisions', () => {
  const original = '[^0-9] ^42[abc] [^x] ^Z'
  const { request } = toVeniceRequest({ model: flash, messages: [{ role: 'user', content: original }] })
  const payload = toClassicRequest(request)
  const guard = protectNumericCarets(payload)
  assert.equal(guard.count, 2)
  assert.equal(restoreNumericCarets(payload.prompt[0].content, guard.marker), original)
  assert.equal(toClassicRequest(request).prompt[0].content, original)
  assert.equal(restoreNumericCarets('＾Z ＾0 __VW_CARET__1', guard.marker), '＾Z ^0 __VW_CARET__1')
  const collision = { systemPrompt: '＾', prompt: [{ content: '__VW_CARET__1 [^0]' }] }
  const before = structuredClone(collision)
  assert.equal(protectNumericCarets(collision), undefined)
  assert.deepEqual(collision, before)
  assert.equal(restoreNumericCarets('＾4 __VW_CARET__2', undefined), '＾4 __VW_CARET__2')
})

test('smart route uses classic for short Flash turns and agent for long prompts', () => {
  const tools = [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }]
  const short = toVeniceRequest({ model: DEFAULT_MODEL, messages: [{ role: 'user', content: 'short' }], tools })
  assert.equal(routeForRequest({ model: DEFAULT_MODEL }, short), 'classic')
  const long = toVeniceRequest({ model: DEFAULT_MODEL, messages: [{ role: 'user', content: 'x'.repeat(140000) }], tools })
  assert.equal(routeForRequest({ model: DEFAULT_MODEL }, long), 'agent')
  assert.equal(routeForRequest({ model: DEFAULT_MODEL }, short, 'agent'), 'agent')
})

test('route override applies to generated answers and the judge without changing the model ID', () => {
  const fixture = `
    import { createServer } from 'node:http'
    import { once } from 'node:events'
    import { createServer as handler } from '${new URL('../src/lib/server.mjs', import.meta.url)}'
    const routed = []
    const chat = async (body, route) => {
      routed.push([body.modelId, route])
      const content = routed.length === 1 ? '{"content":"done","status":"done","tool_calls":[]}' : '{"verdict":"finished"}'
      const event = x => 'data: ' + JSON.stringify(x) + '\\n\\n'
      return new Response(body.prompt ? JSON.stringify({ kind: 'content', content }) + '\\n'
        : event({ type: 'response.output_text.delta', delta: content }) + event({type: 'response.completed'}))
    }
    const service = createServer(handler({ chat })).listen(0, '127.0.0.1')
    await once(service, 'listening')
    try {
      const res = await fetch('http://127.0.0.1:' + service.address().port + '/v1/chat/completions', {
        method: 'POST', body: JSON.stringify({ model: process.env.TEST_MODEL, stream: false,
          messages: [{ role: 'user', content: 'ready?' }, { role: 'tool', content: 'ok' }],
          tools: [{ type: 'function', function: { name: 'read' } }] }),
      })
      if (!res.ok) throw Error(await res.text())
      await res.text()
      console.log(JSON.stringify(routed))
    } finally { service.close(); service.closeAllConnections() }
  `
  for (const [route, id, endpoint] of [['classic', DEFAULT_MODEL, '/api/inference/chat'],
      ['agent', flash, '/api/inference/chat/agents/ad-hoc'], ['invalid', flash, '/api/inference/chat']]) {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', fixture], {
      timeout: 10000, encoding: 'utf8', env: { ...process.env, TEST_MODEL: id,
        VENICE_WEB_CHAT_ROUTE: route, VENICE_WEB_JUDGE: '1', VENICE_WEB_JUDGE_MODEL: id,
        VENICE_WEB_LOG_FILE: '', VENICE_WEB_DIAGNOSTICS: '0', VENICE_WEB_DUMP: '', VENICE_WEB_DEBUG: '' },
    })
    assert.deepEqual(JSON.parse(out.trim().split('\n').at(-1)), [[id, endpoint], [id, endpoint]])
  }
})
