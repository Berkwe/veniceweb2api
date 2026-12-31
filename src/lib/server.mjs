/**
 * HTTP layer: an OpenAI-compatible `/v1/chat/completions` (streaming and not)
 * plus `/v1/models` and `/health`.
 *
 * Reply handling: reasoning deltas stream straight through, and so does content
 * when tools are not emulated. With emulated tools the message is read to the end
 * first, because the whole text has to be parsed before we know whether it is an
 * answer or a tool call; those deltas are buffered and replayed in order. An SSE
 * keepalive comment bridges the silent stretches.
 */
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { createAdmission, discard, withHeadersTimeout, withRetryAfter } from './admission.mjs'
import { chatRouteOverride, debug, dumpFile, host, judgeEnabled, judgeModelFor, judgeTimeoutMs, port, providerID, toolFormat } from './config.mjs'
import {
  RequestError, isRateLimit, requiredToolChoice,
  applyFallback,
  rejectInvalidCalls,
  buildJudgeRequest,
  countTokens,
  imageTokens,
  mappedPromptTokens,
  inspectCalls,
  isEmptyAnswer,
  judgeDecision,
  NATIVE_CALL_REMINDER,
  parseJudgeVerdict,
  parseToolReply, parseXmlToolReply, XML_RETRY_REMINDER, XML_NATIVE_CALL_REMINDER,
  preferAnswer,
  serverLoopMessage,
  shouldRetry,
  MAX_IMAGES,
  imageFromBytes,
  imageFromDataUrl,
  sseReader,
  toVeniceRequest,
  withRetryReminder,
} from './emulate.mjs'
import {
  CLASSIC_PATH, classicReader, classicPromptTokens, hasRewrittenCaret,
  protectNumericCarets, restoreNumericCarets, samplingOptions, toClassicRequest,
} from './classic.mjs'
import { MODELS, openCodeLimit, routeFor } from './models.mjs'
import { openVeniceInDefaultBrowser } from './browser.mjs'
import { diagnostic, debugRaw, log, preview, warn } from './log.mjs'
import { deepStripNulls, repairJsonControlChars } from './sanitize.mjs'
import { AGENT_IMAGE_PATH, INFERENCE_PATH, SignInError, loadSession, resetSessionCache, serializeRequest, upstreamChat } from './venice.mjs'
import {
  ImageRequestError,
  agentRequest,
  editInstruction,
  generationInstruction,
  imageCollector,
  imagesResponse,
  parseCount,
  parseResponseFormat,
  parseSize,
  pickEditModel,
  pickImageModel,
  seedsFor,
} from './imagegen.mjs'

const logToolName = name => /^[a-zA-Z0-9._:-]{1,64}$/.test(name) ? name : '[other]'
const TOOL_NOT_FOUND_PHRASE = 'tool not found'
const TOOL_NOT_FOUND_PATTERN = /tool not found/gi
const REASONING_DELTA_PATTERN = /^response\.(reasoning_text|reasoning_summary_text)\.delta$/

// Smart-route probing and the actual send both need the classic representation.
// Cache it by the immutable mapped request so route selection does not rebuild
// the complete history a third time. Sampling and image identities are part of
// the key because both affect the classic payload.
const classicRequestCache = new WeakMap()
function invalidateClassicRequest(request) {
  classicRequestCache.delete(request)
}
function classicRequestFor(request, mapping) {
  const images = mapping.images ?? []
  const sampling = mapping.sampling
  const cached = classicRequestCache.get(request)
  if (cached?.images === images && cached.sampling === sampling) return cached.payload
  const payload = toClassicRequest(request, mapping)
  classicRequestCache.set(request, { images, sampling, payload })
  return payload
}

/**
 * Prefer classic for short Flash turns: unlike the agent endpoint it does not
 * run Venice's hidden native-tool loop. Keep long prompts on agent because the
 * measured classic window is only 34k tokens for these variants. An explicit
 * VENICE_WEB_CHAT_ROUTE always wins.
 */
export function routeForRequest(body, mapping, override = chatRouteOverride) {
  const selected = routeFor(body.model, override)
  if (override || selected !== 'agent') return selected
  const model = MODELS[body.model]
  if (!model?.classicWindow || mapping.images?.length) return selected
  try {
    const imageTokensUsed = mapping.images?.reduce((total, image) => total + imageTokens(image.data), 0) ?? 0
    const fits = request => classicPromptTokens(classicRequestFor(request, mapping)) + imageTokensUsed <= model.classicWindow
    const recovery = withRetryReminder(mapping.request, NATIVE_CALL_REMINDER)
    return fits(mapping.request) && fits(recovery) ? 'classic' : selected
  } catch {
    return selected
  }
}

const json = (res, status, payload) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}

/** Correlation only; never include credentials in trace metadata. */
export function requestTrace(id, sink = { log, warn }) {
  return {
    log: (...parts) => sink.log(`[req=${id}]`, ...parts),
    warn: (...parts) => sink.warn(`[req=${id}]`, ...parts),
  }
}
function openaiError(res, status, message, type = 'venice_web_error', code, retryAfter) {
  if (res.destroyed || res.writableEnded) return
  const error = { message, type, code }
  if (status === 429 && retryAfter) {
    if (res.headersSent) error.retry_after = retryAfter
    else res.setHeader('retry-after', retryAfter)
  }
  if (!res.headersSent) return json(res, status, { error })
  // A keepalive or a real delta has committed the HTTP status.
  res.end('data: ' + JSON.stringify({ error: { ...error, status } }) + '\n\n')
}

/** Largest request body the image routes accept. */
const MAX_IMAGE_BODY = 64 * 1024 * 1024
let lastChallengeBrowserOpen = 0
const CHALLENGE_BROWSER_COOLDOWN_MS = 5 * 60 * 1000

function showChallengeInBrowser() {
  if (Date.now() - lastChallengeBrowserOpen < CHALLENGE_BROWSER_COOLDOWN_MS) return
  lastChallengeBrowserOpen = Date.now()
  openVeniceInDefaultBrowser()
    .then(() => log('opened https://venice.ai/chat/classic in the default browser'))
    .catch((error) => warn('could not open Venice in the default browser:', error.message))
}

/** The whole request body, or a 413-shaped error past `limit` bytes. */
async function readRaw(req, limit = Infinity) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) {
      const error = new ImageRequestError(`request body is larger than ${Math.round(limit / 1024 / 1024)} MB`)
      error.status = 413
      throw error
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function parseJsonText(raw) {
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch (error) {
    // JSON forbids raw control characters inside strings; some clients send a
    // literal 0x00 byte anyway, which makes JSON.parse throw.
    const repaired = repairJsonControlChars(raw)
    if (repaired === raw) throw error
    return JSON.parse(repaired)
  }
}

async function readJson(req) {
  const raw = (await readRaw(req, 64 * 1024 * 1024)).toString('utf8')
  if (!raw.trim()) throw new RequestError('empty request body')
  try { return parseJsonText(raw) } catch { throw new RequestError('request body is not valid JSON') }
}

// One timer per pending read. A long generation is fine while bytes arrive.
const idleMs = Number(process.env.VENICE_WEB_STREAM_IDLE_MS ?? 120000)
async function readWithTimeout(reader, ms = idleMs) {
  if (!(ms > 0)) return reader.read()
  let timer
  try {
    return await Promise.race([reader.read(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new DOMException('Upstream stream idle timeout', 'TimeoutError')), ms)
    })])
  } finally {
    clearTimeout(timer)
  }
}

function sendChat(chat, request, mapping, signal) {
  if (!mapping.classic) return chat(request, INFERENCE_PATH, signal, mapping.images)
  const payload = classicRequestFor(request, mapping)
  if (request.modelId === 'deepseek-v4-1-flash-1214' && mapping.emulatedTools && mapping.toolNames?.size) {
    const protectedText = protectNumericCarets(payload)
    mapping.caretMarker = protectedText?.marker
    if (protectedText && mapping.stats) mapping.stats.protectedCarets = protectedText.count
  }
  const model = MODELS[request.modelId]
  const limit = model?.classicWindow ?? model?.window
  const vision = mapping.images?.reduce((n, image) => n + imageTokens(image.data), 0) ?? 0
  if (limit && classicPromptTokens(payload) + vision > limit) {
    throw new RequestError('Prompt exceeds the measured context window of ' + limit, 'context_length_exceeded')
  }
  return chat(payload, CLASSIC_PATH, signal, [])
}

/** Model catalog in OpenAI shape. */
function modelList() {
  return {
    object: 'list',
    data: Object.entries(MODELS).map(([id, model]) => ({
      id,
      object: 'model',
      owned_by: providerID,
      name: model.name,
      kind: model.kind ?? 'chat',
      ...(model.kind === 'image' ? {} : {
        context_length: model.window ?? model.context,
        max_output_tokens: openCodeLimit(model).output,
        vision: !!model.vision,
        reasoning: model.reasoning,
      }),
    })),
  }
}

/**
 * Reads an upstream stream to completion, yielding deltas that are safe to
 * forward while it runs: reasoning always, content only when tools are not
 * emulated (in emulated mode the whole text has to be parsed first).
 *
 * The returned generator resolves to the collected state. With `stopServerLoop`
 * it stops early when Venice's own agent loop runs past `SERVER_LOOP_STEPS` and
 * sets `serverLoop` (see the comment in `apply`).
 * @returns {AsyncGenerator<object, {text: string, answer: string, reasoning: string, terminal: boolean, chunks: object[], steps: Set<string>, nativeTools: Set<string>, nativeExternalTools: Set<string>, serverLoop: boolean, incomplete: boolean}>}
 */
export async function* collectStream(upstreamBody, mapping, chunk, { stopServerLoop = false, signal } = {}) {
  const reader = upstreamBody.getReader()
  // Some transports resolve the headers before cancellation is wired to the
  // body. Wake a pending read immediately on downstream disconnect.
  const onAbort = () => discard(reader, signal.reason)
  signal?.addEventListener('abort', onAbort, { once: true })
  let firstText = true
  let firstReasoning = true
  const stats = mapping.stats
  // Count literal mentions independently from native routing. Never save model
  // text or make dispatch/retry decisions based on the wording of a reply.
  const tails = new Map()
  function observe(field, delta) {
    if (!stats || !delta || typeof delta !== 'string') return
    const carry = tails.get(field) ?? ''
    const combined = carry + delta
    const phrase = TOOL_NOT_FOUND_PHRASE
    TOOL_NOT_FOUND_PATTERN.lastIndex = 0
    let hits = 0
    let match
    while ((match = TOOL_NOT_FOUND_PATTERN.exec(combined))) {
      // Count a match only when it contributes at least one new byte. A
      // complete phrase retained from the previous delta must not be counted
      // again when the next delta arrives.
      if (match.index + phrase.length > carry.length) hits++
    }
    if (hits) stats[field] = (stats[field] ?? 0) + hits
    tails.set(field, combined.slice(-(phrase.length - 1)))
  }
  function reasoning(delta) {
    if (delta && firstReasoning) {
      firstReasoning = false
      mapping.onFirstReasoning?.()
    }
    if (stats) stats.reasoningChars = (stats.reasoningChars ?? 0) + delta.length
    observe('reasoningToolNotFound', delta)
    state.reasoningParts.push(delta)
    return chunk({ reasoning_content: delta })
  }
  const stream = mapping.classic ? classicReader() : sseReader()
  const state = {
    text: '',
    textParts: [],
    classic: !!mapping.classic,
    answer: '',
    reasoning: '',
    reasoningParts: [],
    envelopeCandidate: '',
    terminal: false,
    chunks: [],
    steps: new Set(),
    nativeTools: new Set(),
    nativeExternalTools: new Set(),
    nativeExternalSteps: new Set(),
    envelopeTextSeen: false,
    serverLoop: false,
    incomplete: false,
    events: {},
  }
  const itemTypes = new Map()
  const typesById = new Map()
  const nativeType = 'veniceai:tool_call_generation'
  if (stats) stats.attempts = (stats.attempts ?? 0) + 1

  const apply = (event) => {
    const served = event.type === 'veniceai:serving_model' ? event.model
      : event.type === 'response.output_item.done' && event.item?.type === 'message' ? event.item.model_id : null
    if (served && mapping.request?.modelId && served !== mapping.request.modelId) {
      throw new Error('Venice served ' + served + ' instead of ' + mapping.request.modelId)
    }
    if (event.type === 'error' || event.type === 'response.failed') {
      observe('upstreamToolNotFound', event.message ?? event.error?.message ?? event.response?.error?.message)
      const codes = [event.status, event.code, event.error?.status, event.error?.code, event.response?.error?.status, event.response?.error?.code]
      if (codes.includes('stream_over_activity_timeout')) throw new DOMException('Upstream stream duration exceeded', 'TimeoutError')
      if (codes.some(code => code === 429 || code === '429' || code === 'rate_limit_exceeded')) {
        throw new Error('Upstream error (429)')
      }
      const denied = codes.find(code => [402, '402', 403, '403'].includes(code))
      if (denied) throw Object.assign(new Error('Upstream access denied'), { upstreamStatus: Number(denied) })
      throw new Error(event.message ?? event.error?.message ?? event.response?.error?.message ?? 'Venice generation failed')
    }
    if (event.type === 'response.output_item.added' && event.item?.type) {
      if (event.item.id != null) typesById.set(event.item.id, event.item.type)
      if (event.output_index != null) itemTypes.set(event.output_index, event.item.type)
    }
    if (event.type === 'response.output_item.done' && /server_function_call/.test(event.item?.type ?? '')) {
      // Dedicated result/error fields only, never the input arguments or a
      // duplicate of model text from response.completed.
      const result = event.item.output ?? event.item.error ?? event.item.result
      if (result != null) {
        observe('upstreamToolNotFound', typeof result === 'string' ? result : JSON.stringify(result))
        tails.delete('upstreamToolNotFound')
      }
    }
    if (event.type === 'response.output_item.done' && event.item?.type === 'veniceai:compaction') {
      const original = event.item.original_token_count
      const originalTokens = Number.isSafeInteger(original) && original >= 0 ? original : null
      const summaryChars = typeof event.item.summary === 'string' ? event.item.summary.length : 0
      state.compacted = { originalTokens, summaryChars }
      mapping.onCompaction?.(state.compacted)
    }
    // Venice runs its own agent loop inside one response. When the model calls a
    // tool natively instead of through the envelope, Venice tries to run it
    // itself, answers "Tool not found" and lets the model go again - up to ten
    // steps - and none of that reaches the client. After a few rounds the model
    // is convinced its tools are broken and gives up without a result (the
    // "done, but no answer until I ask again" sessions, 2026-11-05). Each step is
    // one `veniceai:tool_call_generation` item; the names it tried are in
    // `detected_tools`.
    if (debug) {
      state.events[event.type] = (state.events[event.type] ?? 0) + 1
      if (event.type === 'response.output_item.done' && /server_function_call/.test(event.item?.type ?? '')) {
        debugRaw(`${mapping.request.modelId} server item ${event.item.type}`, JSON.stringify(event.item).slice(0, 2000))
      }
    }
    if (event.type === 'veniceai:tool_call_generation.in_progress') {
      // One marker can report several parallel tools. Count it once, even
      // without an ID, and deduplicate replays of a known ID (including 0).
      const step = event.item_id ?? Symbol('anonymous step')
      if (event.item_id != null) typesById.set(step, nativeType)
      state.steps.add(step)
      for (const tool of event.detected_tools ?? []) {
        if (typeof tool?.name !== 'string' || !tool.name) continue
        state.nativeTools.add(tool.name)
        if (mapping.toolNames?.size && (tool.type === 'Unrecognized' || mapping.toolNames.has(tool.name))) {
          state.nativeExternalTools.add(tool.name)
          state.nativeExternalSteps.add(step)
        }
      }
    } else if (event.item?.type === nativeType && event.item.id != null) {
      state.steps.add(event.item.id)
    }
    if ((event.type === 'veniceai:tool_call_generation.in_progress' || event.item?.type === nativeType) &&
        stopServerLoop && mapping.emulatedTools && serverLoopReached(state, mapping.request?.reasoningMode)) {
      state.serverLoop = true
      state.terminal = true
      return STOP
    }
    if (event.type === 'response.output_text.delta') {
      const delta = event.delta ?? ''
      const itemType = typesById.get(event.item_id) ?? itemTypes.get(event.output_index)
      if (itemType === 'reasoning') return reasoning(delta)
      if (mapping.emulatedTools && itemType === nativeType) {
        observe('nativeTextToolNotFound', delta)
        return null
      }
      observe('textToolNotFound', delta)
      const canonicalText = !mapping.emulatedTools || itemType === 'message' ||
        (!state.nativeTools.size && !state.nativeExternalTools.size) || state.envelopeTextSeen
      if (firstText && delta && canonicalText) {
        firstText = false
        mapping.onFirstText?.()
      }
      if (mapping.emulatedTools) {
        // XML tool calls are terminal-safe after the closing tag and canonical
        // parser gate. Classic has no explicit completion event, so stop the
        // upstream reader here instead of waiting for the model's final prose.
        if (mapping.classic && mapping.toolFormat === 'xml' && delta) {
          const candidate = state.textParts.join('') + delta
          const parsed = parseXmlToolReply(candidate, mapping.toolSchemas)
          if (parsed.complete && parsed.tool_calls?.length) {
            state.textParts.push(delta)
            state.terminal = true
            // Reader cancellation is handled in the outer finally block; this
            // leaves the provider body drained/cancelled before dispatch.
            return STOP
          }
        }
        // Do not treat arbitrary native-tool prose as proof that an external
        // envelope exists. Keep only a tiny prefix for classification; the full
        // text remains in textParts for the normal parser.
        if (!state.envelopeTextSeen && state.envelopeCandidate.length < 128) {
          state.envelopeCandidate += delta.slice(0, 128 - state.envelopeCandidate.length)
          // A leading brace alone is not evidence of our JSON contract. Native
          // errors and prose can start with `{`; only a known envelope key may
          // defer the native-loop fast cut while the payload is completed.
          state.envelopeTextSeen = /^\s*\{\s*"(?:content|status|tool_calls)"\s*:/.test(state.envelopeCandidate)
        }
        state.textParts.push(delta)
      }
      else {
        state.answer += delta
        return chunk({ content: delta })
      }
    }
    if (REASONING_DELTA_PATTERN.test(event.type)) {
      return reasoning(event.delta ?? '')
    }
    if (event.type === 'response.completed') {
      state.terminal = true
      return STOP
    }
    if (event.type === 'response.incomplete') {
      if (!mapping.emulatedTools) throw new Error('Venice generation was incomplete')
      state.incomplete = true
      return STOP
    }
    return null
  }

  try {
    for (;;) {
      signal?.throwIfAborted()
      const { value, done } = await readWithTimeout(reader, mapping.idleMs)
      signal?.throwIfAborted()
      let stop = false
      for (const event of stream.feed(value, done)) {
        const live = apply(event)
        if (live === STOP) {
          stop = true
          break
        }
        if (live) yield live
      }
      if (done || stop) break
    }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    discard(reader)
    if (stats && state.nativeExternalSteps.size) {
      stats.nativeExternalSteps = (stats.nativeExternalSteps ?? 0) + state.nativeExternalSteps.size
      stats.nativeExternalAttempts = (stats.nativeExternalAttempts ?? 0) + 1
    }
    if (stats && state.reasoningParts.length && !state.textParts.length && !state.answer && state.terminal && !state.serverLoop) {
      stats.reasoningOnly = (stats.reasoningOnly ?? 0) + 1
    }
  }
  if (state.textParts.length) state.text = state.textParts.join('')
  if (state.reasoningParts.length) state.reasoning = state.reasoningParts.join('')
  if (mapping.classic && mapping.caretMarker && state.text) {
    state.text = restoreNumericCarets(state.text, mapping.caretMarker)
  }
  return state
}

/** Returned by `apply()` to end the stream early. */
const STOP = Symbol('stop')

/**
 * Finite ceilings for Venice's internal loop. Thinking/native rounds can need
 * more time before envelope text arrives; non-thinking native traps stop early.
 */
const SERVER_LOOP_STEPS = 12
const THINKING_NATIVE_STEPS = 40
// External client tools cannot execute inside Venice's internal agent loop.
// Stop on the first detected external/native step, before Venice can answer it
// with a hidden "Tool not found" result and ask the model to try again.
const NATIVE_EXTERNAL_STEPS = 1

function serverLoopReached(state, reasoningMode) {
  // Thinking can emit reasoning before its first JSON envelope, but one
  // external/native client-tool step is already enough to trigger recovery.
  if (!state.envelopeTextSeen && state.nativeExternalSteps.size >= NATIVE_EXTERNAL_STEPS) return true
  const thinking = reasoningMode === 'enabled' || reasoningMode === 'adaptive'
  if (thinking && !state.envelopeTextSeen && state.nativeTools.size) return state.steps.size > THINKING_NATIVE_STEPS
  return state.steps.size > SERVER_LOOP_STEPS || (!thinking && state.steps.size > 1 && state.nativeTools.size > 0 && !state.envelopeTextSeen)
}

/**
 * Asks the judge whether a reply without tool calls may end the turn. Any
 * failure (network, timeout, an unreadable verdict) returns `null`, which keeps
 * the reply: the judge can only add a retry, never block an answer.
 */
export async function askJudge(body, message, signal, chat = upstreamChat) {
  const model = judgeModelFor(body.model)
  const timeout = AbortSignal.timeout(judgeTimeoutMs)
  try {
    const request = buildJudgeRequest(body, message, model)
    const mapping = { request, classic: routeFor(model, chatRouteOverride) === 'classic', emulatedTools: true }
    const judgeSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    const response = await sendChat(chat, request, mapping, judgeSignal)
    if (!response.ok) {
      discard(response.body)
      warn(`  ~ judge: HTTP ${response.status}, keeping the reply`)
      return null
    }
    const collected = collectStream(response.body, mapping, () => null, { signal: judgeSignal })
    let step
    do step = await collected.next()
    while (!step.done)
    if (!step.value.terminal) return null
    const verdict = parseJudgeVerdict(step.value.text)
    if (!verdict) warn(`  ~ judge: unreadable verdict ${preview(step.value.text, 80)}, keeping the reply`)
    return verdict
  } catch (error) {
    warn('  ~ judge failed, keeping the reply:', error.message)
    return null
  }
}

/**
 * Yields OpenAI chunks for one request.
 *
 * Reliability: an empty reply, prose instead of the envelope, an envelope that
 * cannot be read, a tool call the agent cannot execute, `status: continue`
 * without a tool call, and a turn the judge says ended too early all get another
 * upstream attempt (free on the web plan). `preferAnswer()` decides whether the
 * retry replaces the first answer, so a retry can never blank out a good reply.
 */
export async function* openaiChunks(body, mapping, upstreamBody, signal, trace = { log, warn }, { chat = upstreamChat, judge = askJudge } = {}) {
  const { log, warn } = trace
  const id = `chatcmpl-${randomUUID().replaceAll('-', '')}`
  const created = Math.floor(Date.now() / 1000)
  const chunk = (delta, finish = null, extra = {}) => ({
    id,
    object: 'chat.completion.chunk',
    created,
    model: body.model,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...extra,
  })

  yield chunk({ role: 'assistant', content: '' })

  let state = yield* collectStream(upstreamBody, mapping, chunk, { stopServerLoop: mapping.emulatedTools, signal })
  let message = null

  if (mapping.emulatedTools) {
    const stats = mapping.stats
    const required = requiredToolChoice(body)
    const available = [...mapping.toolNames]
    let attempt = 0
    const read = (text, collected, attemptMapping = mapping) => {
      // every attempt, not only the one that is kept: discarded retries are where
      // the odd replies hide
      debugRaw(
        `${body.model} attempt ${++attempt} • ${collected.steps.size} venice step(s)` +
          `${collected.nativeTools.size ? ` • native calls ${[...collected.nativeTools].join(',')}` : ''}` +
          `${collected.serverLoop ? ' • stopped' : ''} • ${JSON.stringify(collected.events)}`,
        text,
      )
      if (collected.nativeExternalTools.size) {
        // This is a routing signal, NOT confirmation of an upstream error.
        const names = [...collected.nativeExternalTools].slice(0, 8).map(logToolName)
        log(`  ~ native external attempt=${attempt} detected=${names.join(',')} steps=${collected.nativeExternalSteps.size}`)
      }
      const literalFields = ['reasoningToolNotFound', 'nativeTextToolNotFound', 'textToolNotFound', 'upstreamToolNotFound']
      const literalCount = literalFields.reduce((sum, field) => sum + (stats?.[field] ?? 0), 0)
      if (literalCount) {
        const channels = literalFields.filter(field => stats?.[field]).join(',')
        log(`  ~ literal "Tool not found" observed count=${literalCount} channels=${channels}`)
      }
      if (collected.serverLoop) {
        if (stats) stats.nativeLoops = (stats.nativeLoops ?? 0) + 1
        log(`  ~ venice tool loop stopped after ${collected.steps.size} steps (native calls: ${[...collected.nativeTools].slice(0, 8).map(logToolName).join(', ') || '?'})`)
        return serverLoopMessage()
      }
      // A partial envelope is not safe to dispatch, even if JSON repair finds
      // what looks like a complete tool call before the interrupted stream.
      if (!collected.terminal) {
        if (stats) stats.incomplete = (stats.incomplete ?? 0) + 1
        return { ...serverLoopMessage(), incomplete: true }
      }
      // XML is experimental and classic-only. The gate is evaluated for this
      // attempt, so an agent route (or an agent retry) always remains JSON.
      const parsed = attemptMapping.classic && attemptMapping.toolFormat === 'xml'
        ? parseXmlToolReply(text, attemptMapping.toolSchemas)
        : parseToolReply(text)
      if (parsed.truncated) {
        // Classic has no terminal event. A clean HTTP EOF can still cut
        // through a tool payload. Never dispatch a syntactically repaired prefix.
        collected.terminal = false
        collected.truncated = true
        if (stats) stats.truncated = (stats.truncated ?? 0) + 1
        return { ...serverLoopMessage(), incomplete: true }
      }
      if (!parsed.xmlValidated) for (const rename of inspectCalls(parsed, attemptMapping.toolSchemas)) log(`  ~ tool name ${rename}`)
      if (body.parallel_tool_calls === false && parsed.tool_calls?.length > 1) {
        const reason = 'parallel_tool_calls is false. Return only the next single tool call and wait for its result'
        parsed.dropped.push(...parsed.tool_calls.map(() => reason))
        parsed.problems = [reason]
        parsed.parallelViolation = true
        parsed.tool_calls = null
      }
      if (stats) {
        stats.dropped = (stats.dropped ?? 0) + parsed.dropped.length
        stats.repaired = (stats.repaired ?? 0) + parsed.repaired.length
      }
      for (const repaired of parsed.repaired ?? []) log(`  ~ repaired tool call: ${repaired}`)
      for (const dropped of parsed.dropped ?? []) {
        log(`  ~ dropped tool call: ${dropped} • valid_calls=${parsed.tool_calls?.length ?? 0}`)
      }
      // Failed native external calls are not evidence of client tool execution.
      // Legitimate Venice built-ins (e.g. view_media) must not taint an answer.
      if (collected.nativeExternalTools.size && !parsed.tool_calls?.length) {
        if (stats) stats.nativeContamination = (stats.nativeContamination ?? 0) + 1
        return { ...serverLoopMessage(), nativeContamination: true }
      }
      return parsed
    }
    message = read(state.text, state, mapping)
    const last = body.messages?.findLast(item => item.role !== 'system' && item.role !== 'developer')
    const assess = candidate => {
      // XML classic mode accepts ordinary final text without a tool tag.
      if (mapping.classic && mapping.toolFormat === 'xml' && !required && !candidate.sawEnvelope &&
          !candidate.tool_calls && !candidate.problems?.length && !candidate.truncated) {
        return { retry: false }
      }
      return shouldRetry({
        message: candidate, lastRole: last?.role, available, schemas: mapping.toolSchemas, required,
        acceptDone: (body.tool_choice ?? 'auto') === 'auto',
      })
    }
    let judged = 0
    let formatRetries = 0
    let pendingCorrection
    let recoveryRequest = mapping.request
    // Set when a retry fell into Venice's native tool loop. The reply it
    // replaced is retried again, so the next reminder has to explain the native
    // loop instead of repeating the reason of the first reply.
    let nativeLoopRetry = false
    const attemptMappingForReminder = (currentMapping, xmlReminder, jsonReminder) =>
      currentMapping.classic && currentMapping.toolFormat === 'xml' ? xmlReminder : jsonReminder

    // Up to two extra attempts while the reply is unhelpful. Every trigger is
    // structural (see shouldRetry); a reply that ends the turn right after a tool
    // result is checked by the judge instead. The two budgets are separate: when
    // they were shared, two format retries used everything up and the answer the
    // last retry produced reached the user without the judge ever seeing it
    // (a made-up "the tools all returned Tool not found", 2026-11-05).
    for (;;) {
      signal?.throwIfAborted()
      // Reuse a verdict once after a native loop or transport interruption.
      // Save the next judge call for a genuinely different reply.
      const repeating = pendingCorrection
      let decision = repeating?.decision ?? assess(message)
      pendingCorrection = undefined
      if (nativeLoopRetry && decision.retry && !decision.reason.startsWith('judge:')) {
        // Both facts matter: the external tools exist, and the reply that was
        // kept still needs valid argument names.
        decision = {
          ...decision,
          reason: `${decision.reason} after a native loop`,
          reminder: attemptMappingForReminder(mapping, XML_NATIVE_CALL_REMINDER, `${NATIVE_CALL_REMINDER} ${decision.reminder}`),
        }
      }
      nativeLoopRetry = false
      if (decision.judge) {
        if (!judgeEnabled || judged >= 2) break
        judged++
        const judgeStart = Date.now()
        const verdict = await judge(body, message, signal)
        if (stats) {
          stats.judges = judged
          stats.judgeMs = (stats.judgeMs ?? 0) + Date.now() - judgeStart
          if (!verdict) stats.judgeFailures = (stats.judgeFailures ?? 0) + 1
        }
        if (verdict) log(`  ~ judge: ${verdict.verdict}${verdict.reason ? ` (${preview(verdict.reason, 100)})` : ''}`)
        decision = judgeDecision(verdict?.verdict)
      }
      if (!decision.retry) break
      const correction = decision.reason.startsWith('judge:')
      if (!correction && formatRetries++ >= 2) break

      log(`  ~ ${decision.reason}, retrying...`)
      try {
        // the retry resends the same image parts, so their bytes go along again
        if (!repeating || repeating.nativeLoop) {
          const reminder = repeating ? NATIVE_CALL_REMINDER : decision.reminder
          recoveryRequest = withRetryReminder(recoveryRequest,
            attemptMappingForReminder(mapping, XML_RETRY_REMINDER, reminder))
        }
        // Spend the last format attempt on classic only if the entire prompt
        // fits the measured window. Keep agent-only features for other turns.
        const window = MODELS[body.model]?.classicWindow
        const fallback = !chatRouteOverride && mapping.classic === false && window && formatRetries === 2 &&
          message.serverLoop && !message.incomplete && !mapping.images.length &&
          classicPromptTokens(classicRequestFor(recoveryRequest, mapping)) <= window
        const retryMapping = { ...mapping, request: recoveryRequest, classic: fallback ? true : mapping.classic }
        // XML is opt-in only on actual classic attempts. Agent retries always
        // parse/send the JSON envelope, while classic retries retain XML.
        retryMapping.toolFormat = retryMapping.classic && mapping.toolFormat === 'xml' && !retryMapping.compactRunner ? 'xml' : 'json'
        if (stats) {
          stats.retries = (stats.retries ?? 0) + 1
          if (fallback) stats.fallback = 'classic'
        }
        const retryResponse = await sendChat(chat, recoveryRequest, retryMapping, signal)
        if (!retryResponse.ok) {
          discard(retryResponse.body)
          if (retryResponse.status === 429) {
            throw Object.assign(new Error('Upstream error (429)'), { retryAfter: retryResponse.headers?.get('retry-after') })
          }
          if ([402, 403].includes(retryResponse.status)) {
            throw Object.assign(new Error('Upstream access denied'), { upstreamStatus: retryResponse.status })
          }
          if (retryResponse.status >= 500) throw new Error('Retry returned HTTP ' + retryResponse.status)
          break
        }
        // Recovery always has a finite loop guard, including the last retry.
        const retryState = yield* collectStream(retryResponse.body, retryMapping, chunk, {
          stopServerLoop: true, signal,
        })
        const retryMessage = read(retryState.text, retryState, retryMapping)
        if (correction && retryState.terminal &&
            !retryMessage.tool_calls && !retryMessage.serverLoop &&
            retryMessage.status === message.status && retryMessage.content === message.content) {
          log('  ~ correction repeated the same answer, stopping')
          break
        }
        // A genuine format fix wins even when both envelopes contain text.
        // A judge correction must itself be usable, and may replace a final
        // answer only when the verdict permits it or it supplies valid tools.
        const usable = retryState.terminal && !assess(retryMessage).retry
        const improved = correction
          ? usable && preferAnswer(retryMessage, message, { replaceAnswer: decision.replaceAnswer })
          : usable || !state.terminal || preferAnswer(retryMessage, message)
        if (retryState.terminal && improved) {
          state = retryState
          message = retryMessage
          log('  ~ retry improved the reply')
        } else {
          log('  ~ retry did not improve the reply, keeping the first')
          if (correction) {
            if (!retryMessage.serverLoop || retryMessage.incomplete || repeating) break
            pendingCorrection = { decision, nativeLoop: true }
            continue
          }
          if (retryMessage.serverLoop && !retryMessage.incomplete) nativeLoopRetry = true
        }
      } catch (error) {
        warn('  ~ retry failed:', error.message)
        if (error.stage === 'model_availability') break
        if (signal?.aborted || error instanceof SignInError || error.upstreamStatus ||
            isRateLimit(error.message) || error.name === 'TimeoutError') throw error
        // A transient failure must not discard the remaining bounded budget.
        if (correction) {
          if (repeating) break
          pendingCorrection = { decision }
        }
        continue
      }
    }

    // Never forward a blank assistant turn: it is invisible in the client.
    rejectInvalidCalls(message)
    if (stats) {
      stats.toolCalls = message.tool_calls?.length ?? 0
      const acceptedXmlPlain = mapping.classic && mapping.toolFormat === 'xml' && !required &&
        !message.sawEnvelope && !message.tool_calls && !message.problems?.length && !message.truncated
      if (message.problems?.length || message.serverLoop || (!acceptedXmlPlain && !message.sawEnvelope) ||
          (!message.tool_calls?.length && (required || message.status === 'continue' || message.brokenEnvelope))) {
        stats.recoveryFailed = true
      }
    }
    if (state.truncated) throw new Error('Venice tool reply was truncated')
    if (message.parallelViolation) throw new Error('Venice did not satisfy parallel_tool_calls')
    if (state.terminal && !message.serverLoop && isEmptyAnswer(message)) {
      if (stats) stats.recoveryFailed = true
      throw new Error('Empty upstream tool response')
    }
    if (required && (!message.tool_calls?.length || (required !== true && message.tool_calls.some(call => call.function.name !== required)))) throw new Error('Venice did not satisfy tool_choice')
    applyFallback(message, message.serverLoop ? '' : state.text)
  }

  if (!state.terminal) throw new Error('the Venice stream ended before response.completed')
  if (state.classic && hasRewrittenCaret(state.text || state.answer)) {
    if (mapping.stats) mapping.stats.caretRewrite = true
    warn('Classic response contains a possible citation rewrite. Check regular expressions in the output.')
  }
  if (!mapping.emulatedTools && !state.answer.trim()) throw new Error('Empty upstream response')
  for (const buffered of state.chunks) yield buffered

  let finish = 'stop'
  let contentForUsage = state.answer

  if (mapping.emulatedTools) {
    contentForUsage = message.content ?? ''
    if (message.tool_calls) {
      finish = 'tool_calls'
      contentForUsage += JSON.stringify(message.tool_calls)
      log(`  <- tools: ${message.tool_calls.map(call => logToolName(call.function.name)).join(' | ')}`)
      yield chunk({
        content: message.content || '',
        tool_calls: message.tool_calls.map((call, index) => ({ index, ...call })),
      })
    } else {
      log(`  <- no tools${message.status ? ` • status ${message.status}` : ''} • chars=${message.content?.length ?? 0}`)
      yield chunk({ content: message.content ?? '' })
    }
  }

  const prompt = mapping.promptTokens ?? mappedPromptTokens(mapping.request, mapping.images)
  const completion = countTokens(contentForUsage) + countTokens(state.reasoning)
  yield chunk({}, finish, {
    usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion },
  })
}

/** A failed upstream image request, answered with `status`. */
class UpstreamImageError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

/** Runs one agent image request and returns its images. */
async function imageRequest(label, body, files, requestedModel, signal) {
  let upstream
  try {
    upstream = await upstreamChat(body, AGENT_IMAGE_PATH, signal, files)
  } catch (error) {
    throw new UpstreamImageError(error instanceof SignInError ? error.status : 502, error.message)
  }
  if (!upstream.ok) {
    discard(upstream.body)
    throw new UpstreamImageError(upstream.status, `Venice responded HTTP ${upstream.status}`)
  }
  const collector = imageCollector()
  const reader = upstream.body.getReader()
  const stream = sseReader()
  try {
    for (;;) {
      const { value, done } = await readWithTimeout(reader)
      for (const event of stream.feed(value, done)) collector.feed(event)
      if (done) break
    }
  } catch (error) {
    discard(reader)
    throw new UpstreamImageError(error.name === 'TimeoutError' ? 504 : 502, `${label} failed: ${error.message}`)
  }
  const { images, text } = collector.result()
  if (!images.length) {
    throw new UpstreamImageError(502, `${label} failed: Venice returned no image${text.trim() ? ` (agent said: ${preview(text, 200)})` : ''}`)
  }
  for (const image of images) {
    if (image.model && image.model !== requestedModel) throw new UpstreamImageError(502, `Asked for ${requestedModel}, Venice used ${image.model}`)
    if (image.flags.is_blurred || image.flags.is_content_violation) warn(`   ~ Venice flagged an image: ${JSON.stringify(image.flags)}`)
  }
  return images
}

/**
 * Runs one agent call per image, in parallel, and answers the client. Several
 * images in one call come back identical, so `n` is `n` calls.
 */
async function answerImages(res, label, instructions, files, model, format) {
  const abort = new AbortController()
  res.on('close', () => abort.abort())
  let batches
  try {
    batches = await Promise.all(instructions.map((text) => imageRequest(label, agentRequest(text, files), files, model, abort.signal)))
  } catch (error) {
    abort.abort()
    if (error instanceof UpstreamImageError) return openaiError(res, error.status, error.message)
    throw error
  }
  const images = batches.flat()
  log(`   <- ${images.length} image(s) • ${images.map((image) => `${image.width ?? '?'}x${image.height ?? '?'} ${image.data.length} B`).join(', ')}`)
  return json(res, 200, imagesResponse(images, format))
}

/** A JSON body, with a 400 instead of a 500 when it does not parse. */
function imageJson(raw) {
  try {
    const body = parseJsonText(raw.toString('utf8'))
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TypeError()
    return body
  } catch {
    throw new ImageRequestError('the request body is not valid JSON or is not an object')
  }
}

/** `POST /v1/images/generations` (OpenAI shape) on the free image models. */
async function handleImageGenerations(req, res) {
  const body = imageJson(await readRaw(req, MAX_IMAGE_BODY))
  if (typeof body.prompt !== 'string' || !body.prompt.trim()) throw new ImageRequestError('prompt is required')
  const model = pickImageModel(body.model)
  const n = parseCount(body.n)
  const size = parseSize(body.size)
  const format = parseResponseFormat(body.response_format)
  log(`-> image ${model} • n=${n}${size ? ` • ${size.width}x${size.height}` : ''} • ${preview(body.prompt, 80)}`)
  const instructions = seedsFor(n).map((seed) => generationInstruction({ prompt: body.prompt, model, size, seed }))
  return answerImages(res, 'image generation', instructions, [], model, format)
}

/** The reference images of an edit request, from multipart files or JSON data URLs. */
async function editImages(values) {
  const images = []
  for (const value of values) {
    let image = null
    if (value && typeof value === 'object' && typeof value.arrayBuffer === 'function') {
      image = imageFromBytes(value.type, Buffer.from(await value.arrayBuffer()))
      if (!image) throw new ImageRequestError(`image must be PNG, JPEG, WebP or GIF, got ${value.type || 'an untyped file'}`)
    } else {
      const url = typeof value === 'string' ? value : (value?.image_url?.url ?? value?.image_url ?? value?.url)
      image = imageFromDataUrl(url)
      if (!image) {
        throw new ImageRequestError(
          typeof url === 'string' && /^https?:/i.test(url)
            ? 'image URLs are not fetched; send the image as a file or a base64 data URL'
            : 'image must be a file or a base64 data URL of a PNG, JPEG, WebP or GIF',
        )
      }
    }
    if (!images.some((known) => known.mediaId === image.mediaId)) images.push(image)
  }
  if (!images.length) throw new ImageRequestError('image is required')
  if (images.length > MAX_IMAGES) throw new ImageRequestError(`at most ${MAX_IMAGES} images per edit`)
  return images
}

/** `POST /v1/images/edits` (OpenAI shape, multipart or JSON) on the free edit models. */
async function handleImageEdits(req, res) {
  const raw = await readRaw(req, MAX_IMAGE_BODY)
  const type = String(req.headers['content-type'] ?? '')
  let fields
  let values
  if (type.toLowerCase().startsWith('multipart/form-data')) {
    let form
    try {
      form = await new Response(raw, { headers: { 'content-type': type } }).formData()
    } catch {
      throw new ImageRequestError('the multipart body could not be read')
    }
    fields = Object.fromEntries([...form.entries()].filter(([, value]) => typeof value === 'string'))
    values = [...form.getAll('image'), ...form.getAll('image[]')]
    if (form.has('mask')) throw new ImageRequestError('mask is not supported; describe the change in the prompt')
  } else {
    fields = imageJson(raw)
    values = [fields.image, fields.images].flat().filter((value) => value != null)
    if (fields.mask != null) throw new ImageRequestError('mask is not supported; describe the change in the prompt')
  }
  if (typeof fields.prompt !== 'string' || !fields.prompt.trim()) throw new ImageRequestError('prompt is required')
  const model = pickEditModel(fields.model)
  const n = parseCount(fields.n)
  const format = parseResponseFormat(fields.response_format)
  const images = await editImages(values)
  log(`-> edit ${model} • n=${n} • ${images.length} reference(s) • ${preview(fields.prompt, 80)}`)
  const instructions = seedsFor(n).map((seed) => editInstruction({ prompt: fields.prompt, model, seed }))
  return answerImages(res, 'image edit', instructions, images, model, format)
}

async function handleChat(req, res, recordOutcome, chat, heartbeatMs, autoRoute = false) {
  const requestId = randomUUID()
  res.setHeader('x-request-id', requestId)
  const trace = requestTrace(requestId)
  const { log, warn } = trace
  const started = Date.now()
  const stats = { requestId, stage: 'validation' }
  const outcome = (stage, status) => {
    Object.assign(stats, { stage, status })
    recordOutcome(stage, status)
  }
  res.once('close', () => diagnostic({
    ...stats, status: res.writableFinished ? stats.status ?? res.statusCode : 499,
    elapsedMs: Date.now() - started,
  }))
  res.once('finish', () => log(`finished: HTTP=${res.statusCode}, elapsed_ms=${Date.now() - started}`))
  res.once('close', () => {
    if (!res.writableFinished) warn(`connection closed early, elapsed_ms=${Date.now() - started}`)
  })
  const body = await readJson(req)
  const mapping = toVeniceRequest(body, { format: 'json' })
  // Set sampling before smart-route probing so the cached classic payload is
  // exactly the one that will be sent upstream.
  mapping.sampling = samplingOptions(body, MODELS[body.model])
  mapping.classic = (autoRoute ? routeForRequest(body, mapping) : routeFor(body.model, chatRouteOverride)) === 'classic'
  // Build the XML prompt only after route selection. This prevents XML from
  // leaking onto agent requests while allowing classic fallback attempts to use
  // the experimental sieve. Keep the initial JSON mapping for agent routes.
  mapping.toolFormat = mapping.classic ? toolFormat : 'json'
  if (mapping.toolFormat === 'xml') {
    const xmlMapping = toVeniceRequest(body, { format: 'xml' })
    // Respect the mapper's effective contract: compact run_code remains JSON
    // until a dedicated XML runner grammar exists.
    Object.assign(mapping, xmlMapping, { classic: true, toolFormat: xmlMapping.toolFormat })
  }
  Object.assign(stats, { model: body.model, route: mapping.classic ? 'classic' : 'agent' })
  mapping.stats = stats
  if (mapping.images.length && !MODELS[body.model].vision) throw new RequestError('This model does not support images')

  // Venice rejects null bytes ("String must not contain null bytes", HTTP 400)
  // and a nested leak in the system prompt breaks the whole session, so scrub
  // the outgoing payload. Tool results are the usual source (grep/cat/tail over
  // a binary file).
  const scrubbed = deepStripNulls(mapping.request)
  const scrubbedBody = deepStripNulls(body)
  const nulls = scrubbed + scrubbedBody
  // Route fitting may have cached a classic copy before the NUL scrub. Never
  // send that pre-scrub representation after the mapped request was mutated.
  if (scrubbed) invalidateClassicRequest(mapping.request)
  if (nulls) log(`   ~ scrubbed ${nulls} NUL byte(s) before sending upstream`)

  if (dumpFile) {
    try {
      const images = mapping.images.map(({ mediaId, mimeType, data }) => ({ mediaId, mimeType, bytes: data.length }))
      writeFileSync(dumpFile, JSON.stringify({ body, mapping: { ...mapping, images } }, null, 1))
    } catch {
      /* ignore */
    }
  }

  mapping.onFirstReasoning = () => { stats.firstReasoningMs ??= Date.now() - started }
  mapping.onCompaction = ({ originalTokens, summaryChars }) => {
    stats.compactions = (stats.compactions ?? 0) + 1
    stats.compactedTokens = originalTokens
    stats.summaryChars = summaryChars
    warn(`Venice compacted the prompt (${originalTokens ?? '?'} original tokens, ${summaryChars} summary characters)`)
  }
  mapping.onFirstText = () => {
    stats.firstTextMs ??= Date.now() - started
    log(`first upstream text elapsed_ms=${Date.now() - started}`)
  }
  // Share the serialization with upstreamChat; long histories used to pay for
  // the same full JSON.stringify once for diagnostics and once for transport.
  const payload = serializeRequest(mapping.request, true)
  mapping.promptTokens = mappedPromptTokens(mapping.request, mapping.images)
  stats.mappedMs = Date.now() - started
  stats.shortenedResults = mapping.shortenedResults
  if (mapping.savedToolChars) stats.savedToolChars = mapping.savedToolChars
  stats.stream = body.stream !== false
  const effort = body.reasoning_effort ?? body.reasoningEffort ?? body.reasoning?.effort
  stats.requestedEffort = ['max', 'high', 'medium', 'low', 'minimal', 'adaptive', 'auto', 'none', 'disabled', 'off'].includes(effort)
    ? effort : effort == null ? 'default' : 'other'
  stats.reasoningMode = mapping.request.reasoningMode
  stats.messages = body.messages.length
  stats.toolsOffered = mapping.toolNames.size
  stats.upstreamBytes = Buffer.byteLength(payload)
  stats.reasoningChars = 0
  stats.withTools = mapping.emulatedTools
  log(`mapped route=${mapping.classic ? 'classic' : 'agent'} elapsed_ms=${Date.now() - started}, mode=${mapping.request.reasoningMode}, shortened_results=${mapping.shortenedResults}, upstream_bytes=${Buffer.byteLength(payload)}`)
  const names = [...mapping.toolNames]
  log(
    `-> ${body.model} • ${body.messages?.length ?? 0} msgs • ${names.length} tools${names.length ? ` [${names.map(logToolName).join(',')}]` : ''}${mapping.images.length ? ` • ${mapping.images.length} image(s)` : ''} • stream=${body.stream !== false}`,
  )

  const abort = new AbortController()
  if (res.destroyed) return
  req.on('aborted', () => abort.abort())
  res.once('close', () => {
    if (!res.writableEnded) abort.abort()
  })

  // Wait for the first real delta (or heartbeat) before committing HTTP 200.
  const startStream = () => {
    if (!res.headersSent) res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
      connection: 'keep-alive',
    })
  }

  // Long prompts may spend the entire idle interval waiting for upstream
  // headers. Cover that phase too. The response lifetime owns this timer.
  if (body.stream !== false) {
    const keepalive = setInterval(() => {
      if (res.writableEnded || res.destroyed || res.writableNeedDrain) return
      startStream()
      res.write(': keepalive\n\n')
    }, heartbeatMs)
    res.once('close', () => clearInterval(keepalive))
  }

  let upstream
  try {
    upstream = await sendChat(chat, mapping.request, mapping, abort.signal)
  } catch (error) {
    if (abort.signal.aborted) return
    if (error instanceof RequestError) throw error
    const status = error instanceof SignInError ? error.status : error.name === 'TimeoutError' ? 504 : 502
    const stage = error instanceof SignInError ? error.stage : error.name === 'TimeoutError' && error.stage === 'headers' ? 'headers' : 'transport'
    if (stage === 'challenge') showChallengeInBrowser()
    if (stage === 'model_availability') {
      Object.assign(stats, { stage, status: 403, availability: error.availability })
      return openaiError(res, 403, error.message, 'permission_error', 'model_not_free')
    }
    stats.curlCode = error.curlCode
    outcome(stage, status)
    warn(`request failed stage=${stage} HTTP=${status} elapsed_ms=${Date.now() - started}`)
    return openaiError(res, status, error.message, status === 429 ? 'rate_limit_error' : status === 504 ? 'timeout_error' : undefined, undefined, error.retryAfter)
  }

  if (!upstream.ok) {
    if (upstream.status === 429) {
      discard(upstream.body)
      outcome('inference', 429)
      const retry = upstream.headers.get('retry-after')
      return openaiError(res, 429, 'Venice rate limit', 'rate_limit_error', undefined, retry)
    }
    discard(upstream.body)
    outcome('inference', upstream.status)
    warn(`request failed stage=inference HTTP=${upstream.status} elapsed_ms=${Date.now() - started}`)
    return openaiError(res, upstream.status, `Venice responded HTTP ${upstream.status}`)
  }

  stats.headersMs = Date.now() - started
  log(`upstream headers elapsed_ms=${Date.now() - started}`)
  const chunks = openaiChunks(body, mapping, upstream.body, abort.signal, trace, { chat, judge: (body, message, signal) => askJudge(body, message, signal, chat) })
  const streamError = error => {
    if (abort.signal.aborted) return
    if (error instanceof SignInError) {
      outcome(error.stage, error.status)
      return openaiError(res, error.status, error.message, error.status === 429 ? 'rate_limit_error' : undefined, undefined, error.retryAfter)
    }
    if ([402, 403].includes(error.upstreamStatus)) {
      outcome('stream', error.upstreamStatus)
      return openaiError(res, error.upstreamStatus, `Venice responded HTTP ${error.upstreamStatus}`, 'permission_error')
    }
    const status = isRateLimit(error.message) ? 429 : error.name === 'TimeoutError' ? 504 : 502
    const type = status === 429 ? 'rate_limit_error' : status === 504 ? 'timeout_error' : 'venice_web_error'
    const message = status === 429 ? 'Venice rate limit' : status === 504 ? 'Venice stream timeout' : 'Upstream chat did not complete'
    outcome(status === 504 && error.stage === 'headers' ? 'headers' : 'stream', status)
    warn('stream error:', status, error.message)
    return openaiError(res, status, message, type, undefined, error.retryAfter)
  }

  if (body.stream === false) {
    const message = { role: 'assistant', content: '' }
    let finish = 'stop'
    let usage = null
    try {
      for await (const part of chunks) {
        if (part.usage) usage = part.usage
        const choice = part.choices?.[0]
        if (!choice) continue
        if (choice.delta.content) message.content += choice.delta.content
        if (choice.delta.reasoning_content) message.reasoning = (message.reasoning ?? '') + choice.delta.reasoning_content
        if (choice.delta.tool_calls) message.tool_calls = choice.delta.tool_calls.map(({ index, ...call }) => call)
        if (choice.finish_reason) finish = choice.finish_reason
      }
    } catch (error) {
      return streamError(error)
    }
    if (message.tool_calls && !message.content) message.content = null
    if (!message.content && !message.tool_calls) message.content = ''
    stats.firstVisibleMs = Date.now() - started
    outcome('completed', 200)
    return json(res, 200, {
      id: `chatcmpl-${randomUUID().replaceAll('-', '')}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: body.model,
      choices: [{ index: 0, message, finish_reason: finish }],
      usage,
    })
  }

  try {
    let role
    for await (const part of chunks) {
      abort.signal.throwIfAborted()
      if (part.choices[0].delta.role) { role = part; continue }
      startStream()
      const delta = part.choices[0].delta
      if (delta.content || delta.tool_calls) stats.firstVisibleMs ??= Date.now() - started
      if (role) {
        res.write('data: ' + JSON.stringify(role) + '\n\n')
        role = null
      }
      if (!res.write('data: ' + JSON.stringify(part) + '\n\n')) {
        await once(res, 'drain', { signal: abort.signal })
      }
    }
    res.write('data: [DONE]\n\n')
    if (!abort.signal.aborted) outcome('completed', 200)
  } catch (error) {
    return streamError(error)
  }
  res.end()
}

export function createServer({ chat, startup = {}, heartbeatMs = 15_000, maxConcurrent, headersTimeoutMs, autoRoute = false } = {}) {
  const admission = createAdmission(maxConcurrent)
  const provider = withRetryAfter(upstreamChat)
  chat = withHeadersTimeout(chat ?? provider.chat, headersTimeoutMs)
  // This is a passive snapshot, never a billable inference probe.
  let lastChat = null
  function recordOutcome(stage, status) {
    startup.failure = null
    lastChat = { stage, status, at: new Date().toISOString() }
  }
  return async function handler(req, res) {
    try {
      let url
      try { url = new URL(req.url, 'http://localhost') } catch { throw new RequestError('invalid request URL') }
      if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
        const session = await loadSession().catch(() => null)
        return json(res, 200, {
          ok: !!session && !startup.failure && (!lastChat || lastChat.status === 200),
          startupFailure: startup.failure ?? null,
          lastChat,
          account: session?.email ?? null,
          provider: providerID,
          models: Object.keys(MODELS).length,
          admission: admission.snapshot(),
        })
      }

      if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
        return json(res, 200, modelList())
      }

      if (req.method === 'POST' && /\/(?:images\/(?:generations|edits)|chat\/completions)$/.test(url.pathname)) {
        if (!admission.accept(res)) {
          res.setHeader('retry-after', '1')
          res.setHeader('connection', 'close')
          return openaiError(res, 503, 'Too many requests in progress. Retry shortly.', 'server_error', 'server_busy')
        }
        if (url.pathname.endsWith('/images/generations')) return await handleImageGenerations(req, res)
        if (url.pathname.endsWith('/images/edits')) return await handleImageEdits(req, res)
        return await handleChat(req, res, recordOutcome, chat, heartbeatMs, autoRoute)
      }

      if (req.method === 'POST' && url.pathname === '/reload') {
        provider.reset()
        resetSessionCache()
        const session = await loadSession({ force: true })
        startup.failure = null
        lastChat = null
        return json(res, 200, { ok: true, account: session.email ?? null })
      }

      openaiError(res, 404, `unknown endpoint: ${req.method} ${url.pathname}`, 'not_found')
    } catch (error) {
      if (error instanceof SignInError) return openaiError(res, error.status, error.message)
      if (error instanceof ImageRequestError) return openaiError(res, error.status ?? 400, error.message, 'invalid_request_error')
      if (error instanceof RequestError) return openaiError(res, error.status, error.message, 'invalid_request_error', error.code)
      warn('request error:', error.stack ?? error.message)
      if (!res.headersSent) openaiError(res, 500, error.message)
      else res.end()
    }
  }
}

export { host, port }
