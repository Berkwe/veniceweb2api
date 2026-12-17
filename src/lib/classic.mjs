/**
 * The classic chat route (`POST /api/inference/chat`), the one venice.ai's
 * ordinary chat uses. Pure: request building and stream reading only.
 *
 * Why it exists: the agent route (`/agents/ad-hoc`) runs only three of the free
 * models. For every other model id it answers with DeepSeek V4.1 Flash
 * Uncensored and says so only in the finished message item's `model_id`
 * (measured 2026-11-25 by @Vednix, 24 of 27 models; docs/PROTOCOL.md §2d). The classic
 * route serves the model that was asked for and names it (`servingModelId`).
 *
 * The proxy keeps building the agent-shaped request (`toVeniceRequest()`): tool
 * emulation, reminders and attachment placement are text and work on both
 * routes, and retries append to it. `toClassicRequest()` converts that request
 * at send time.
 */
import { randomUUID } from 'node:crypto'
import { openCodeLimit } from './models.mjs'

export const CLASSIC_PATH = '/api/inference/chat'

/** The route's own limit for `temperature` (it answers 400 above 2). */
const MAX_TEMPERATURE = 2

const dataUrl = (image) => `data:${image.mimeType};base64,${Buffer.from(image.data).toString('base64')}`

const clamp = (value, min, max) => Math.min(max, Math.max(min, value))
const finite = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)

/**
 * Sampling settings the classic route honours (the agent route ignores them):
 * `temperature` (0-2), `top_p` and `max_tokens` / `max_completion_tokens`,
 * capped at the model's output limit. A `max_tokens` equal to the output
 * limit `sync` wrote for a windowed model is not forwarded (see below).
 */
export function samplingOptions(body = {}, model = {}) {
  const out = {}
  const temperature = finite(body.temperature)
  if (temperature !== undefined) out.temperature = clamp(temperature, 0, MAX_TEMPERATURE)
  const topP = finite(body.top_p)
  if (topP !== undefined) out.topP = clamp(topP, 0, 1)
  const max = finite(body.max_completion_tokens) ?? finite(body.max_tokens)
  // OpenCode sends the model's configured output limit with every request. For a
  // model with a measured window that limit is a share of the window, written
  // by `sync` so OpenCode compacts in time; it is not a wish to cut the reply
  // there, and a large file write would end mid-envelope. Only another value
  // is a real cap.
  const bookkeeping = model.window && max === openCodeLimit(model).output && max < model.output
  if (max !== undefined && max > 0 && !bookkeeping) out.maxResponseTokens = Math.floor(model.output ? Math.min(max, model.output) : max)
  return out
}

/**
 * Joins consecutive messages of the same role into one. The classic route keeps
 * only the LAST of several user messages in a row and drops the others
 * silently (measured 2026-11-25: "code word two" followed by the question was
 * forgotten, 2/2 models; joined, both answered). The proxy's own requests are
 * full of such runs (the request, then the format reminder; a tool result, then
 * the reminder). `isFile` messages are kept as they are and end a run: a
 * message before a document survived on both models.
 */
export function mergeRuns(prompt) {
  const out = []
  for (let i = 0; i < prompt.length;) {
    const first = prompt[i++]
    if (first.isFile || i === prompt.length || prompt[i].isFile || prompt[i].role !== first.role) {
      out.push(first)
      continue
    }
    // Join once. Rejoining a growing history for every adjacent tool result
    // copies the entire prefix repeatedly when an agent reads many files.
    const parts = first.content ? [first.content] : []
    const imagePath = [...(first.imagePath ?? [])]
    while (i < prompt.length && !prompt[i].isFile && prompt[i].role === first.role) {
      const message = prompt[i++]
      if (message.content) parts.push(message.content)
      if (message.imagePath) for (const image of message.imagePath) imagePath.push(image)
    }
    out.push({ role: first.role, content: parts.join('\n\n'), ...(imagePath.length ? { imagePath } : {}) })
  }
  return out
}

/**
 * The size of a classic-route request in the unit a model's `window` is
 * measured in (characters / 4, docs/PROTOCOL.md §2d): the system prompt and
 * every message, images left out.
 */
export function classicPromptTokens(body) {
  let chars = String(body?.systemPrompt ?? '').length
  for (const item of body?.prompt ?? []) chars += String(item?.content ?? '').length
  return Math.ceil(chars / 4)
}

/**
 * Converts the agent-shaped request into the classic body.
 *
 * - `systemPrompt.instructions` becomes the `systemPrompt` string (the route
 *   rejects an object), and Venice's own system prompt is turned off.
 * - Each message becomes `{ role, content }` with its text parts joined;
 *   `input_image` parts become data URLs in `imagePath` on the same message.
 * - Consecutive messages of one role are joined (`mergeRuns()`): the route
 *   would keep only the last of them.
 * - `enableLargeContextChat` is always on: without it the route keeps only the
 *   tail of a long prompt and drops the start silently (§2d).
 *
 * @param {object} request agent-shaped request (`toVeniceRequest().request`)
 * @param {{ images?: object[], sampling?: object }} extra
 */
export function toClassicRequest(request, { images = [], sampling = {} } = {}) {
  const byId = new Map(images.map((image) => [image.mediaId, image]))
  const prompt = []
  for (const message of request.messages ?? []) {
    const parts = Array.isArray(message.content) ? message.content : []
    const text = parts
      .filter((part) => part?.type === 'output_text' || part?.type === 'input_text')
      .map((part) => part.text ?? '')
      .join('\n')
    const imagePath = []
    for (const part of parts) {
      if (part?.type === 'input_image' && byId.has(part.media_id)) imagePath.push(dataUrl(byId.get(part.media_id)))
    }
    const role = ['user', 'assistant', 'system'].includes(message.role) ? message.role : 'user'
    const own = { role, content: text, ...(imagePath.length ? { imagePath } : {}) }
    prompt.push(own)
  }
  const instructions = request.systemPrompt?.instructions
  return {
    requestId: randomUUID().replaceAll('-', '').slice(0, 7),
    modelId: request.modelId,
    prompt: mergeRuns(prompt),
    ...(instructions ? { systemPrompt: instructions } : {}),
    includeVeniceSystemPrompt: false,
    reasoning: request.reasoningMode !== undefined && request.reasoningMode !== 'disabled',
    enableLargeContextChat: true,
    webEnabled: false,
    webScrapeEnabled: false,
    xSearchEnabled: false,
    conversationType: 'text',
    isCharacter: false,
    ...sampling,
  }
}

// The classic service can remove ^0 entirely or renumber ^12 as a citation.
// Encode only numeric carets in the outgoing copy of a tool conversation.
// Never infer the original digits from an already damaged reply.
export function protectNumericCarets(payload) {
  if (!payload.prompt.some(part => /\^\d/.test(part.content))) return
  const marker = ['＾', '__VW_CARET__'].find(candidate =>
    !payload.systemPrompt?.includes(candidate) && !payload.prompt.some(part => part.content.includes(candidate)))
  if (!marker) return
  let count = 0
  for (const part of payload.prompt) {
    part.content = part.content.replace(/\^(?=\d)/g, () => {
      count++
      return marker
    })
  }
  payload.systemPrompt = (payload.systemPrompt ?? '') +
    `\nIn code, ${marker} before a digit stands for an ASCII caret. Preserve ${marker} verbatim in tool arguments. The client decodes it.`
  return { marker, count }
}

// Tool envelopes are buffered, so a marker split across chunks is safe.
export function restoreNumericCarets(text, marker) {
  if (marker === '＾') return text.replace(/＾(?=\d)/g, '^')
  if (marker === '__VW_CARET__') return text.replace(/__VW_CARET__(?=\d)/g, '^')
  return text
}

/**
 * Reads the classic stream: one JSON object per line (not SSE), e.g.
 *
 *   {"kind":"meta","servingModelId":"qwen3-5-35b-a3b","servingModelName":"Qwen 3.5 35B A3B","references":[]}
 *   {"kind":"meta","completion_id":"chatcmpl-…"}  {"kind":"meta","thinking":true}
 *   {"kind":"content","content":"","reasoning_content":"…"}   reasoning delta
 *   {"kind":"content","content":"PONG"}                         answer delta
 *   {"kind":"status","content":"processing"}                    keepalive on long prompts
 *
 * and translates each line into the agent route's event names, so
 * `collectStream()` reads both routes the same way. The route sends no
 * terminal event: a stream that ends cleanly yields `response.completed`.
 */
export function classicReader() {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let buffer = ''
  let failed = false

  const translate = (line) => {
    const trimmed = line.trim()
    if (!trimmed) return []
    let value
    try {
      value = JSON.parse(trimmed)
    } catch {
      failed = true
      return [{ type: 'error', message: 'Malformed classic stream' }]
    }
    if (value?.error || value?.kind === 'error') {
      failed = true
      const message = typeof value.error === 'string' ? value.error : (value.error?.message ?? value.message ?? value.content ?? 'Classic stream failed')
      return [{ type: 'error', code: value.error?.code ?? value.code, status: value.status ?? value.error?.status, message: `Venice: ${message}` }]
    }
    if (value?.kind === 'content') {
      const out = []
      if (value.reasoning_content) out.push({ type: 'response.reasoning_text.delta', delta: value.reasoning_content })
      if (value.content) out.push({ type: 'response.output_text.delta', output_index: 0, delta: value.content })
      return out
    }
    if (value?.kind === 'meta' && value.servingModelId) {
      return [{ type: 'veniceai:serving_model', model: value.servingModelId, name: value.servingModelName }]
    }
    return []
  }

  return {
    feed(chunk, done) {
      const text = decoder.decode(chunk ?? undefined, { stream: !done })
      const out = []
      let start = 0, index
      while ((index = text.indexOf('\n', start)) >= 0) {
        out.push(...translate(buffer + text.slice(start, index)))
        buffer = ''
        start = index + 1
      }
      buffer += text.slice(start)
      if (done) {
        if (buffer) out.push(...translate(buffer))
        buffer = ''
        if (!failed) out.push({ type: 'response.completed' })
      }
      return out
    },
  }
}

/**
 * True when a classic-route reply carries the mark of Venice's citation
 * renumbering. The route rewrites a caret, a number and an opening bracket in
 * the model's output as a citation: `^4[0-9]` comes back as `^1^[0-9]`, the
 * number replaced by a running index (measured 2026-12-12 on three models,
 * docs/PROTOCOL.md §2d). The original number is lost, so this can only be
 * reported, not repaired.
 */
export const hasRewrittenCaret = (text) => /\^\d+\^ ?\[/.test(String(text ?? ''))
