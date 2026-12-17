// Synthetic conversation only. Never execute generated code.
import { performance } from 'node:perf_hooks'
import { benchmarkEvents } from './bench-events.mjs'

const [url = 'http://127.0.0.1:3463/v1', rounds = '8', history = '504'] = process.argv.slice(2)
const model = process.env.BENCH_MODEL || 'deepseek-v4-1-flash-1214'
const modes = (process.env.BENCH_MODES || 'off,adaptive,high').split(',')
const lines = Number(process.env.BENCH_LINES || 24)
const messages = [
  { role: 'system', content: 'Use run_code when asked. Use JavaScript. Always include a short description.' },
  { role: 'user', content: 'Remember project identifier LIME-842. We will check a series of values.' },
]
const tools = [{
  type: 'function',
  function: {
    name: 'run_code', description: 'Run JavaScript',
    parameters: {
      type: 'object', required: ['code', 'description'],
      properties: { code: { type: 'string' }, description: { type: 'string' } },
    },
  },
}]

function append(i, call) {
  const args = { description: 'Show value ' + i, code: 'console.log(' + i + ')' }
  const tool = call ?? { id: 'task' + i, type: 'function', function: { name: 'run_code', arguments: JSON.stringify(args) } }
  const output = call ? '' : '\n' + ('Sample historical build result ' + i + ' completed successfully. ').repeat(lines)
  messages.push(
    { role: 'assistant', content: '', tool_calls: [tool] },
    { role: 'tool', tool_call_id: tool.id, content: String(i) + output },
  )
}

for (let i = 0; i < Number(history); i++) append(i)
for (let i = 0; i < Number(rounds); i++) {
  const mode = modes[i % modes.length]
  const n = 7200 + i
  messages.push({ role: 'user', content: 'Call run_code once with console.log(' + n + '). Include the remembered project identifier in description.' })
  const start = performance.now()
  const elapsed = () => Math.round(performance.now() - start)
  try {
    const response = await fetch(url + '/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages, tools, stream: true, reasoning_effort: mode }),
      signal: AbortSignal.timeout(300000),
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw Error('HTTP ' + response.status)
    }
    const headers = elapsed()
    let name = '', args = '', id = '', first, finish, thinking, reasoningChars = 0, done = false
    for await (const event of benchmarkEvents(response.body, model)) {
      if (event.error) throw Error('Stream error HTTP ' + (event.error.status ?? 'unknown'))
      if (event.type === 'error') throw Error('Malformed stream data')
      if (event.type === 'done') done = true
      const choice = event.choices?.[0]
      if (choice?.delta?.reasoning_content) {
        thinking ??= elapsed()
        reasoningChars += choice.delta.reasoning_content.length
      }
      const calls = choice?.delta?.tool_calls ?? []
      if (calls.length > 1 || calls[0]?.index > 0) throw Error('Unexpected extra tool call')
      const call = calls[0]
      if (call || choice?.delta?.content) first ??= elapsed()
      if (call) {
        name += call.function?.name || ''
        args += call.function?.arguments || ''
        id += call.id || ''
      }
      if (choice?.finish_reason) finish = choice.finish_reason
    }
    const payload = JSON.parse(args || '{}')
    const code = payload.code?.replace(/\s/g, '').replace(/;$/, '')
    const ok = !!(done && id && finish === 'tool_calls' && name === 'run_code'
      && code === 'console.log(' + n + ')' && payload.description?.includes('LIME-842'))
    console.log(JSON.stringify({ model, i, mode, thinking, reasoningChars, messages: messages.length, headers, first, total: elapsed(), ok, finish }))
    if (ok) append(n, { id, type: 'function', function: { name, arguments: args } })
    else process.exitCode = 1
  } catch (error) {
    console.log(JSON.stringify({ model, i, mode, error: error.message.slice(0, 60), total: elapsed() }))
    process.exitCode = 1
    if (/HTTP (401|402|403|429)/.test(error.message)) break
  }
}
