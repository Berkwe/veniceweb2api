import test from 'node:test'
import assert from 'node:assert/strict'
import { openaiChunks } from '../src/lib/server.mjs'
import { toVeniceRequest } from '../src/lib/emulate.mjs'
import { DEFAULT_MODEL } from '../src/lib/models.mjs'

const trace = { log() {}, warn() {} }
const encoder = new TextEncoder()
const stream = (events) => new ReadableStream({
  start(controller) {
    controller.enqueue(encoder.encode(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')))
    controller.close()
  },
})
const text = (value, end = 'response.completed') => [
  { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
  { type: 'response.output_text.delta', output_index: 0, delta: value },
  ...(end ? [{ type: end }] : []),
]
const toolReply = JSON.stringify({ content: '', status: 'continue', tool_calls: [{ name: 'read', arguments: { path: 'a.txt' } }] })
const native = (name = 'read', type = 'Unrecognized') => ({
  type: 'veniceai:tool_call_generation.in_progress', detected_tools: [{ name, type }],
})
const body = {
  model: DEFAULT_MODEL,
  messages: [{ role: 'user', content: 'Read a.txt' }],
  tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }],
}
// OpenCode Code Mode: the real tools live inside `run_code`, not at top level.
const codeBody = {
  model: DEFAULT_MODEL,
  messages: [{ role: 'user', content: 'Inspect the binary' }],
  tools: [{
    type: 'function',
    function: {
      name: 'run_code',
      description: 'Run JavaScript. Other tools are nested: tools.pwsh, tools.read.',
      parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
    },
  }],
}
const envelope = (toolCalls, content = '') => JSON.stringify({ content, status: 'continue', tool_calls: toolCalls })
const drain = async (generator) => {
  const chunks = []
  for await (const chunk of generator) chunks.push(chunk)
  return chunks
}
const response = (events) => ({ ok: true, body: stream(events) })
const calls = (chunks) => chunks.flatMap((chunk) => chunk.choices[0].delta.tool_calls ?? [])

for (const ending of ['response.incomplete', null]) {
  test(`a partial envelope is retried, never dispatched (${ending ?? 'EOF'})`, async () => {
    const mapping = toVeniceRequest(body)
    mapping.images = [{ mediaId: 'test-image' }]
    let attempts = 0
    const chunks = await drain(openaiChunks(body, mapping, stream(text(toolReply.replace('a.txt', 'partial.txt'), ending)), undefined, trace, {
      chat: async (request, path, signal, images) => {
        attempts++
        assert.equal(request.reasoningMode, 'disabled')
        assert.equal(images, mapping.images)
        return response(text(toolReply))
      },
    }))
    assert.equal(attempts, 1)
    assert.equal(calls(chunks).length, 1)
    assert.equal(calls(chunks)[0].function.arguments, '{"path":"a.txt"}')
  })
}

test('native external loop reports routing without fabricating a literal error or logging arguments', async () => {
  const entries = []
  const observed = { log: (...parts) => entries.push(parts.join(' ')), warn: (...parts) => entries.push(parts.join(' ')) }
  const events = [
    { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
    { type: 'response.output_text.delta', output_index: 0, delta: '{not-json' },
    ...[0, 1, 2].flatMap(n => [
      { type: 'response.output_item.added', output_index: n + 1, item: { type: 'veniceai:tool_call_generation', id: `native-${n}` } },
      { type: 'veniceai:tool_call_generation.in_progress', item_id: `native-${n}`, detected_tools: [{ type: 'Unrecognized', name: n === 0 ? 'shell_exec' : 'read_file' }] },
      { type: 'response.output_item.done', output_index: n + 1, item: { type: 'veniceai:tool_call_generation', id: `native-${n}`, status: 'completed' } },
    ]),
  ]
  const thinkingBody = { ...body, reasoning_effort: 'high' }
  const mapping = toVeniceRequest(thinkingBody)
  mapping.stats = {}
  const result = await drain(openaiChunks(thinkingBody, mapping, stream(events), undefined, observed, {
    chat: async () => response(text(toolReply)),
  }))
  assert.deepEqual(calls(result).map(c => JSON.parse(c.function.arguments)), [{ path: 'a.txt' }])
  assert.equal(mapping.stats.nativeExternalAttempts, 1)
  assert.equal(mapping.stats.nativeLoops, 1)
  assert.equal(mapping.stats.retries, 1)
  assert.equal(mapping.stats.attempts, 2)
  assert.equal(mapping.stats.upstreamToolNotFound, undefined)
  assert.equal(mapping.stats.nativeExternalSteps, 1)
  const joined = entries.join(' ')
  assert.match(joined, /native external attempt=1/)
  assert.doesNotMatch(joined, /Tool not found/)
  assert.match(joined, /shell_exec/)
  assert.match(joined, /steps=1/)
  assert.doesNotMatch(joined, /not-json|a\.txt|arguments/)
})

test('native external failures cannot escape as a final answer after retry exhaustion', async () => {
  const events = [native(), ...text('{"content":"The external tools are broken","status":"done","tool_calls":[]}')]
  let attempts = 0
  const chunks = await drain(openaiChunks(body, toVeniceRequest(body), stream(events), undefined, trace, {
    chat: async () => { attempts++; return response(events) },
  }))
  const content = chunks.map((chunk) => chunk.choices[0].delta.content ?? '').join('')
  assert.equal(attempts, 2)
  assert.equal(calls(chunks).length, 0)
  assert.match(content, /Proxy tool-call recovery failed/)
  assert.doesNotMatch(content, /external tools are broken/)
})

test('legitimate Venice built-ins do not taint a completed final answer', async () => {
  const toolBody = { ...body, messages: [...body.messages, { role: 'tool', content: 'file contents', tool_call_id: 'call-1' }] }
  const events = [native('view_media', 'view_media'), ...text('{"content":"The image is red","status":"done","tool_calls":[]}')]
  let attempts = 0
  const chunks = await drain(openaiChunks(toolBody, toVeniceRequest(toolBody), stream(events), undefined, trace, {
    chat: async () => { attempts++; throw new Error('unexpected retry') },
    judge: async () => ({ verdict: 'finished' }),
  }))
  assert.equal(attempts, 0)
  assert.match(chunks.map((chunk) => chunk.choices[0].delta.content ?? '').join(''), /The image is red/)
})

test('a valid envelope after native external rounds is accepted without a retry', async () => {
  const events = [native(), ...text(toolReply)]
  const chunks = await drain(openaiChunks(body, toVeniceRequest(body), stream(events), undefined, trace, {
    chat: async () => { throw new Error('unexpected retry') },
  }))
  assert.equal(calls(chunks).length, 0)
})

test('a valid run_code call is dispatched even when a nested tool name rides along', async () => {
  const reply = envelope([
    { name: 'run_code', arguments: { code: 'return await tools.pwsh({ command: "dir" })' } },
    { name: 'pwsh', arguments: { command: 'dir' } },
  ])
  let attempts = 0
  const chunks = await drain(openaiChunks(codeBody, toVeniceRequest(codeBody), stream(text(reply)), undefined, trace, {
    chat: async () => { attempts++; throw new Error('unexpected retry') },
  }))
  // the invalid nested name is dropped, the executable call still reaches the agent
  assert.equal(attempts, 0)
  assert.deepEqual(calls(chunks).map((call) => call.function.name), ['run_code'])
})

test('a nested tool name on a Code Mode turn is retried with the runner explanation', async () => {
  const bad = envelope([{ name: 'pwsh', arguments: { command: 'dir' } }])
  const good = envelope([{ name: 'run_code', arguments: { code: 'return 1' } }])
  let attempts = 0
  const chunks = await drain(openaiChunks(codeBody, toVeniceRequest(codeBody), stream(text(bad)), undefined, trace, {
    chat: async (request) => {
      attempts++
      assert.match(request.messages.at(-1).content[0].text, /code runner/)
      return response(text(good))
    },
  }))
  assert.equal(attempts, 1)
  assert.deepEqual(calls(chunks).map((call) => call.function.name), ['run_code'])
})

test('an all-invalid Code Mode reply explains the rejection instead of "(empty reply)"', async () => {
  const bad = envelope([
    { name: 'pwsh', arguments: { command: 'dir' } },
    { name: 'read', arguments: { path: 'a' } },
  ])
  let attempts = 0
  const chunks = await drain(openaiChunks(codeBody, toVeniceRequest(codeBody), stream(text(bad)), undefined, trace, {
    chat: async () => { attempts++; return response(text(bad)) },
  }))
  assert.equal(attempts, 2)
  const content = chunks.map((chunk) => chunk.choices[0].delta.content ?? '').join('')
  assert.match(content, /no calls from this reply were dispatched/)
  assert.match(content, /pwsh/)
  assert.doesNotMatch(content, /\(empty reply\)/)
})

test('a reply that omits the required `code` is recovered by the retry', async () => {
  const bad = envelope([{ name: 'run_code', arguments: { description: 'Probe MCP session' } }])
  const good = envelope([{ name: 'run_code', arguments: { code: 'return 1' } }])
  let attempts = 0
  const chunks = await drain(openaiChunks(codeBody, toVeniceRequest(codeBody), stream(text(bad)), undefined, trace, {
    chat: async (request) => {
      attempts++
      assert.match(request.messages.at(-1).content[0].text, /missing required argument "code"/)
      assert.match(request.messages.at(-1).content[0].text, /exact name its tool schema uses/)
      return response(text(good))
    },
  }))
  assert.equal(attempts, 1)
  assert.deepEqual(calls(chunks).map((call) => call.function.name), ['run_code'])
})

test('a bare-string run_code payload is executed without spending a retry', async () => {
  const reply = '{"content":"","status":"continue","tool_calls":[{"name":"run_code","arguments":"return 1"}]}'
  let attempts = 0
  const chunks = await drain(openaiChunks(codeBody, toVeniceRequest(codeBody), stream(text(reply)), undefined, trace, {
    chat: async () => { attempts++; throw new Error('unexpected retry') },
  }))
  assert.equal(attempts, 0)
  assert.deepEqual(calls(chunks).map((call) => JSON.parse(call.function.arguments)), [{ code: 'return 1' }])
})

test('a retry that itself hits the native loop is retried with the native-call reminder', async () => {
  // the kept reply has real content, so the loop message does not replace it and
  // the next reminder has to carry both facts
  const bad = JSON.stringify({
    content: 'Probing MCP session.',
    status: 'continue',
    tool_calls: [{ name: 'run_code', arguments: { description: 'Probe MCP session' } }],
  })
  const good = envelope([{ name: 'run_code', arguments: { code: 'return 1' } }])
  // two stuck steps of the same native call: collectStream cuts the loop
  const loop = [0, 1].flatMap((n) => [
    { type: 'response.output_item.added', output_index: n, item: { type: 'veniceai:tool_call_generation', id: `tcg_agent-node:llm:${n}` } },
    { type: 'veniceai:tool_call_generation.in_progress', item_id: `tcg_agent-node:llm:${n}`, detected_tools: [{ type: 'Unrecognized', name: 'run_code' }] },
    { type: 'response.output_item.done', output_index: n, item: { type: 'veniceai:tool_call_generation', id: `tcg_agent-node:llm:${n}`, status: 'completed' } },
  ])
  let attempts = 0
  const chunks = await drain(openaiChunks(codeBody, toVeniceRequest(codeBody), stream(text(bad)), undefined, trace, {
    chat: async (request) => {
      attempts++
      const reminder = request.messages.at(-1).content[0].text
      if (attempts === 1) {
        assert.match(reminder, /missing required argument "code"/)
        return response(loop)
      }
      // the third attempt must explain the native loop, not repeat attempt 1
      assert.match(reminder, /Venice internal native-tool routing/)
      assert.match(reminder, /missing required argument "code"/)
      return response(text(good))
    },
  }))
  assert.equal(attempts, 2)
  assert.deepEqual(calls(chunks).map((call) => call.function.name), ['run_code'])
})

for (const recovers of [true, false]) {
  test('interrupted judge correction uses its original verdict once, recovered=' + recovers, async () => {
    const task = { ...body, messages: [...body.messages, { role: 'tool', content: 'found the file', tool_call_id: 'id' }] }
    const original = '{"content":"I will look now.","status":"done","tool_calls":[]}'
    let judges = 0
    const prompts = []
    const result = await drain(openaiChunks(task, toVeniceRequest(task), stream(text(original)), undefined, trace, {
      judge: async () => { judges++; return { verdict: 'stopped_early' } },
      chat: async request => {
        prompts.push(request.messages.at(-1).content.at(-1).text)
        return response(recovers && prompts.length === 2 ? text(toolReply) : [native(), ...text(original)])
      },
    }))
    assert.equal(judges, 1)
    assert.equal(prompts.length, 2)
    assert.match(prompts[1], /Venice internal native-tool routing/)
    assert.equal(calls(result).length, recovers ? 1 : 0)
  })
}

test('an incomplete correction never replaces a completed answer or dispatches partial calls', async () => {
  const toolBody = { ...body, messages: [...body.messages, { role: 'tool', content: 'file contents', tool_call_id: 'call-1' }] }
  let attempts = 0
  const chunks = await drain(openaiChunks(toolBody, toVeniceRequest(toolBody),
    stream(text('{"content":"Original answer","status":"done","tool_calls":[]}')), undefined, trace, {
      judge: async () => ({ verdict: 'missing_result' }),
      chat: async () => { attempts++; return response(text(toolReply, 'response.incomplete')) },
    }))
  assert.equal(attempts, 1)
  assert.equal(calls(chunks).length, 0)
  assert.match(chunks.map((chunk) => chunk.choices[0].delta.content ?? '').join(''), /Original answer/)
})

for (const failure of ['network', 503]) {
  test(`a transient recovery failure uses the remaining retry budget (${failure})`, async () => {
    let attempts = 0
    const chunks = await drain(openaiChunks(body, toVeniceRequest(body), stream(text('not an envelope')), undefined, trace, {
      chat: async () => {
        if (++attempts === 1) {
          if (failure === 'network') throw new Error('temporary network error')
          return { ok: false, status: failure, body: stream([]) }
        }
        return response(text(toolReply))
      },
    }))
    assert.equal(attempts, 2)
    assert.equal(calls(chunks).length, 1)
  })
}

test('authentication failures do not spend extra retries', async () => {
  let attempts = 0
  await drain(openaiChunks(body, toVeniceRequest(body), stream(text('not an envelope')), undefined, trace, {
    chat: async () => { attempts++; return { ok: false, status: 401, body: stream([]) } },
  }))
  assert.equal(attempts, 1)
})

test('an aborted recovery is not retried', async () => {
  const controller = new AbortController()
  const reason = new Error('client disconnected')
  let attempts = 0
  await assert.rejects(drain(openaiChunks(body, toVeniceRequest(body), stream(text('not an envelope')), controller.signal, trace, {
    chat: async () => { attempts++; controller.abort(reason); throw reason },
  })), (error) => error === reason)
  assert.equal(attempts, 1)
})

test('exhausted incomplete replies never dispatch partial tool calls', async () => {
  let attempts = 0
  await assert.rejects(drain(openaiChunks(body, toVeniceRequest(body), stream(text(toolReply, 'response.incomplete')), undefined, trace, {
    chat: async () => { attempts++; return response(text(toolReply, 'response.incomplete')) },
  })), /stream ended before response.completed/)
  assert.equal(attempts, 2)
})

test('incomplete non-emulated streams still fail explicitly', async () => {
  const plain = { model: DEFAULT_MODEL, messages: body.messages }
  await assert.rejects(drain(openaiChunks(plain, toVeniceRequest(plain), stream(text('partial', 'response.incomplete')), undefined, trace)), /generation was incomplete/)
})

test('recovery respects a rate limit without spending another attempt', async () => {
  let attempts = 0
  await assert.rejects(drain(openaiChunks(body, toVeniceRequest(body), stream(text('not an envelope')), undefined, trace, {
    chat: async () => { attempts++; return new Response('', { status: 429 }) },
  })), /429/)
  assert.equal(attempts, 1)
})

const afterTool = { ...body, messages: [
  ...body.messages, { role: 'tool', content: 'exit 1, missing file', tool_call_id: 'id' },
] }
const final = (content, status = 'done') => JSON.stringify({ content, status, tool_calls: [] })
const wrong = final('The file was read.')
const corrected = final('Reading failed because the file was missing.')

async function recovery(start, replies, { task = afterTool, verdicts = [], classic = false } = {}) {
  const mapping = { ...toVeniceRequest(task), classic, stats: {} }
  const wire = raw => classic
    ? new Response(JSON.stringify({ kind: 'content', content: raw }) + '\n')
    : response(text(raw))
  const requests = []
  const judged = []
  const chunks = await drain(openaiChunks(task, mapping, wire(start).body, undefined, trace, {
    judge: async (_, message) => {
      judged.push(message.content)
      return { verdict: verdicts[judged.length - 1] ?? 'finished' }
    },
    chat: async request => {
      const next = replies[requests.length]
      requests.push(request)
      if (next instanceof Error) throw next
      return typeof next === 'string' ? wire(next) : next
    },
  }))
  return {
    content: chunks.map(part => part.choices[0].delta.content ?? '').join(''),
    tools: calls(chunks), requests, judged, stats: mapping.stats,
  }
}

for (const classic of [false, true]) {
  test('an accepted final envelope supersedes a nonempty continue without a call, classic=' + classic, async () => {
    const task = { ...afterTool, model: classic ? 'deepseek-v4-1-flash-1214' : DEFAULT_MODEL }
    const r = await recovery(final('I will check.', 'continue'), [corrected], { task, classic })
    assert.equal(r.content, JSON.parse(corrected).content)
    assert.deepEqual(r.judged, [r.content])
    assert.equal(r.stats.retries, 1)
    assert.equal(r.stats.recoveryFailed, undefined)
  })

  test('an honest failure report may replace a success claim and receives its own review, classic=' + classic, async () => {
    const task = { ...afterTool, model: classic ? 'deepseek-v4-1-flash-1214' : DEFAULT_MODEL }
    const r = await recovery(wrong, [corrected], { task, classic, verdicts: ['ignored_failure', 'finished'] })
    assert.equal(r.content, JSON.parse(corrected).content)
    assert.deepEqual(r.judged, [JSON.parse(wrong).content, r.content])
    assert.equal(r.requests.length, 1)
  })
}

test('a valid question fixes a missing status on the first turn without extra retries', async () => {
  const r = await recovery('{"content":"Working","tool_calls":[]}', [final('Which file?', 'ask')], { task: body })
  assert.equal(r.content, 'Which file?')
  assert.deepEqual(r.judged, [])
  assert.equal(r.stats.retries, 1)
})

test('a forced call still takes priority over an otherwise valid final answer', async () => {
  const task = { ...body, tool_choice: 'required' }
  const r = await recovery(final('Working', 'continue'), [corrected, toolReply], { task })
  assert.equal(r.requests.length, 2)
  assert.equal(r.tools.length, 1)
  assert.equal(r.tools[0].function.name, 'read')
})

test('a stopped-early verdict still requests action, not an arbitrary replacement answer', async () => {
  const r = await recovery(wrong, [corrected], { verdicts: ['stopped_early'] })
  assert.equal(r.content, JSON.parse(wrong).content)
  assert.equal(r.judged.length, 1)
  assert.equal(r.requests.length, 1)
})

for (const candidate of [
  final('Another promise', 'continue'), final(''), 'prose',
  envelope([{ name: 'read', arguments: {} }], 'No file.'),
]) {
  test('a defective correction cannot replace an existing answer: ' + candidate.slice(0, 40), async () => {
    const r = await recovery(wrong, [candidate], { verdicts: ['ignored_failure'] })
    assert.equal(r.content, JSON.parse(wrong).content)
    assert.equal(r.tools.length, 0)
    assert.equal(r.judged.length, 1)
    assert.equal(r.requests.length, 1)
  })
}

for (const failure of ['network', 503]) {
  const transient = () => failure === 'network' ? new Error('connection reset') : new Response(null, { status: failure })
  test('a temporary judge correction failure reuses its prompt, saving review for the new answer: ' + failure, async () => {
    const r = await recovery(wrong, [transient(), corrected], { verdicts: ['missing_result', 'finished'] })
    assert.equal(r.content, JSON.parse(corrected).content)
    assert.deepEqual(r.judged, [JSON.parse(wrong).content, r.content])
    assert.equal(r.requests.length, 2)
    assert.deepEqual(r.requests[1], r.requests[0])
  })
  test('a second temporary interruption exhausts the repeat without another judge: ' + failure, async () => {
    const r = await recovery(wrong, [transient(), transient()], { verdicts: ['missing_result'] })
    assert.equal(r.content, JSON.parse(wrong).content)
    assert.equal(r.judged.length, 1)
    assert.equal(r.requests.length, 2)
  })
}

test('a native tool loop and transport error share a single correction repeat', async () => {
  const loop = () => response([native(), ...text(wrong)])
  const interrupted = () => new Error('connection reset')
  for (const replies of [[loop(), interrupted()], [interrupted(), loop()]]) {
    const r = await recovery(wrong, replies, { verdicts: ['ignored_failure'] })
    assert.equal(r.content, JSON.parse(wrong).content)
    assert.equal(r.requests.length, 2)
    assert.equal(r.judged.length, 1)
    assert.equal(r.tools.length, 0)
  }
})

test('a judge correction still propagates rate limits, permission errors, and timeouts', async () => {
  const options = { verdicts: ['ignored_failure'] }
  await assert.rejects(recovery(wrong, [new Response(null, { status: 429 })], options), /429/)
  await assert.rejects(recovery(wrong, [new Response(null, { status: 403 })], options), { upstreamStatus: 403 })
  await assert.rejects(recovery(wrong, [new DOMException('timeout', 'TimeoutError')], options), { name: 'TimeoutError' })
})

test('max recovery uses the disabled cutoff, counts discarded reasoning, and dispatches once', async () => {
  const request = { ...body, reasoning_effort: 'max' }
  const mapping = { ...toVeniceRequest(request), stats: {} }
  const blank = [{ type: 'response.reasoning_text.delta', delta: 'Tool not found' }, { type: 'response.completed' }]
  const replies = [[{ ...native(), item_id: 1 }, { ...native(), item_id: 2 }, ...text(toolReply.replace('a.txt', 'wrong'))], text(toolReply)]
  const result = await drain(openaiChunks(request, mapping, stream(blank), undefined, trace, {
    chat: async req => {
      assert.equal(req.reasoningMode, 'disabled')
      return response(replies.shift())
    },
  }))
  assert.equal(mapping.request.reasoningMode, 'enabled')
  assert.equal(mapping.stats.nativeExternalSteps, 1)
  assert.equal(mapping.stats.reasoningToolNotFound, 1)
  assert.equal(mapping.stats.reasoningOnly, 1)
  assert.equal(mapping.stats.attempts, 3)
  assert.deepEqual(calls(result).map(c => JSON.parse(c.function.arguments)), [{ path: 'a.txt' }])
})
