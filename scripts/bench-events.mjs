// Shared OpenAI stream checker for the live synthetic exercises.
import { sseReader } from '../src/lib/emulate.mjs'

export async function* benchmarkEvents(body, model) {
  const reader = sseReader()
  let done = false
  function check(event) {
    if (done) throw Error('Unexpected data after [DONE]')
    if (event.model != null && event.model !== model) throw Error('Unexpected model in response')
    done = event.type === 'done'
    return event
  }
  for await (const bytes of body) {
    for (const event of reader.feed(bytes, false)) yield check(event)
  }
  for (const event of reader.feed(undefined, true)) yield check(event)
}
