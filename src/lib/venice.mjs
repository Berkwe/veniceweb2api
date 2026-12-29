/**
 * Venice web client: session file handling, Clerk JWT minting, Cloudflare-safe
 * request headers, client attestation and the upstream inference call.
 *
 * The web app authenticates with a long lived Clerk `__client` cookie, which is
 * exchanged for a ~60 second session JWT. This module owns that exchange and
 * keeps the cookie rotation that Clerk performs while it happens.
 */
import { setTimeout as delay } from 'node:timers/promises'
import { warn } from './log.mjs'
import { discard, waitForResult } from './admission.mjs'
import { readFile } from 'node:fs/promises'
import {
  apiBase,
  attestationTtlMs,
  clerkBase,
  clerkVersion,
  middlefaceVersion,
  requestTimeoutMs,
  sessionFile,
  tokenRefreshSkewMs,
  transport,
} from './config.mjs'
import { curlFetch, findCurl, isCloudflareBlock } from './curl.mjs'
import { atomicWritePrivateFile } from './private-file.mjs'
import { FLASH_41_MODEL_IDS, MODELS } from './models.mjs'

const INFERENCE_PATH = '/api/inference/chat/agents/ad-hoc'
/** Venice's own agent, which makes images; `paidImagesMode=block` keeps it on free models (docs/PROTOCOL.md §5b). */
const AGENT_IMAGE_PATH = '/api/inference/chat/agents/venice?paidImagesMode=block'

let state = null
let sessionFlight = null
const tokenFlights = new WeakMap()
// Scope both the cached result and any pending preparation to the loaded
// session. An older response must never populate a new session after reload.
const attestations = new WeakMap()
// Request mappings are immutable after the server's NUL scrub. Share the JSON
// serialization between diagnostics and transport without changing the payload
// shape sent to Venice. Retry reminders create a new request object and thus a
// naturally separate cache entry.
const serializedRequests = new WeakMap()
const cacheEligibleRequests = new WeakSet()
export function serializeRequest(body, cache = false) {
  if (!body || typeof body !== 'object') return JSON.stringify(body)
  // Only an explicitly marked, server-owned mapping opts into reuse. Direct
  // callers (including mutable test fixtures) always get a fresh serialization.
  if (cache) cacheEligibleRequests.add(body)
  if (cacheEligibleRequests.has(body)) {
    const cached = serializedRequests.get(body)
    if (cached !== undefined) return cached
    const payload = JSON.stringify(body)
    serializedRequests.set(body, payload)
    return payload
  }
  return JSON.stringify(body)
}

/** An error preparing access to the service. Only 401 requires sign-in. */
export class SignInError extends Error {
  constructor(message, stage = 'session', status = 401) {
    super(message)
    this.name = 'SignInError'
    this.stage = stage
    this.status = status
    if (status === 401) this.signIn = 'expired'
  }
}

// Only an actual authorization failure should trigger a client's login UI.
async function identityFailure(response, stage) {
  discard(response.body)
  const status = [401, 403, 429, 503, 504].includes(response.status) ? response.status : 502
  const action = status === 401 ? ' Sign in again on the proxy host.' : ''
  const error = new SignInError(`Identity service ${stage} failed (HTTP ${response.status}).${action}`, stage, status)
  if (status === 429) error.retryAfter = response.headers.get('retry-after')
  throw error
}

function assertActive(session) {
  if (!session || session !== state) throw new SignInError('The active session changed while preparing this request.', 'session', 409)
}

export async function readSession() {
  let data
  try {
    data = JSON.parse(await readFile(sessionFile, 'utf8'))
  } catch {
    throw new SignInError(`cannot read the stored session (${sessionFile}); run the login command`)
  }
  if (typeof data?.client !== 'string' || !data.client || typeof data?.userAgent !== 'string' || !data.userAgent) {
    throw new SignInError(`session file is incomplete (${sessionFile}); run the login command again`)
  }
  return data
}

export async function loadSession({ force = false } = {}) {
  if (state && !force) return state
  if (sessionFlight && !force) return sessionFlight
  if (force) state = null
  const pending = readSession().then(loaded => {
    if (sessionFlight !== pending) throw new SignInError('The active session changed during reload.', 'session', 409)
    state = loaded
    return loaded
  })
  sessionFlight = pending
  try {
    return await pending
  } finally {
    if (sessionFlight === pending) sessionFlight = null
  }
}

export async function saveSession(session = state) {
  assertActive(session)
  atomicWritePrivateFile(sessionFile, JSON.stringify(session, null, 1))
}

export function resetSessionCache() {
  state = null
  sessionFlight = null
}

/** Only venice.ai and its Clerk backend are ever contacted. */
function assertDestination(url) {
  const origin = new URL(url).origin
  if (origin !== clerkBase && origin !== apiBase) throw new Error(`unexpected upstream: ${origin}`)
}

// Only retry failures before connection establishment. A read timeout or
// reset can mean the server already started the generation.
export async function connectWithRetry(connect, signal, sleep = delay) {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted()
    try {
      return await connect()
    } catch (error) {
      signal?.throwIfAborted()
      const code = error.cause?.code ?? error.code
      if (attempt >= 2 || (![5, 6, 7].includes(error.curlCode) &&
        !['EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT'].includes(code))) throw error
      const ms = 400 * 3 ** attempt + Math.floor(Math.random() * 200)
      warn('connection failed', error.curlCode ?? code, 'retry', attempt + 1, 'in', ms, 'ms')
      await sleep(ms, undefined, { signal })
    }
  }
}

/** Which client talks to `url`: curl for the inference host (see config `transport`), fetch otherwise. */
export function transportFor(url) {
  if (new URL(url).origin !== apiBase || transport === 'fetch') return 'fetch'
  if (transport === 'curl') return 'curl'
  return findCurl() ? 'curl' : 'fetch'
}

/**
 * Fetch with the headers the Venice web app sends. Only the `__client` cookie is
 * sent, so Cloudflare's `cf_clearance` (which is bound to the browser) cannot
 * invalidate the session.
 */
export async function veneziaFetch(url, init = {}, expectedSession) {
  assertDestination(url)
  const session = await loadSession()
  assertActive(expectedSession ?? session)
  const headers = new Headers(init.headers)
  headers.set('user-agent', session.userAgent)
  headers.set('origin', 'https://venice.ai')
  headers.set('referer', 'https://venice.ai/')
  headers.set('cookie', `__client=${session.client}`)

  const signal = init.signal ?? AbortSignal.timeout(requestTimeoutMs)
  const client = transportFor(url)
  const response = await connectWithRetry(() =>
    client === 'curl'
      ? curlFetch(url, { method: init.method, headers, body: init.body, signal })
      : fetch(url, { ...init, headers, redirect: 'error', signal }), signal)

  // Clerk rotates __client while it is used; keep the newer value.
  const rotated = response.headers.getSetCookie().find((cookie) => cookie.startsWith('__client='))
  if (rotated) {
    const value = rotated.slice('__client='.length).split(';')[0]
    if (state === session && value && value !== session.client) {
      session.client = value
      await saveSession(session)
    }
  }

  if (isCloudflareBlock(response.status, response.headers)) {
    discard(response.body)
    const challenge = response.headers.get('cf-mitigated') === 'challenge'
    throw new SignInError(
      challenge ? 'Venice requires interactive verification. Open Venice in your browser.'
        : 'The upstream service denied access (HTTP 403). Check access in your browser.',
      challenge ? 'challenge' : 'access_denied', 403,
    )
  }

  return response
}

/** Reads the active session id and account from Clerk. */
async function ensureSessionIdentity(session) {
  const response = await veneziaFetch(`${clerkBase}/v1/client${clerkVersion}`, {
    signal: AbortSignal.timeout(Math.min(requestTimeoutMs, 15000)),
  }, session)
  if (!response.ok) return identityFailure(response, 'identity')
  const data = await response.json()
  assertActive(session)
  const list = data?.response?.sessions ?? data?.client?.sessions
  if (!Array.isArray(list)) throw new SignInError('Invalid identity service response', 'identity', 502)
  const sessions = list.filter((item) => item.status === 'active')
  const chosen = (session.uid && sessions.find((item) => item.user?.id === session.uid)) || sessions[0]
  if (!chosen) throw new SignInError('no active Venice session in the stored cookies', 'identity')
  session.sessionId = chosen.id
  session.uid = chosen.user?.id ?? session.uid
  session.email =
    chosen.user?.email_addresses?.find((item) => item.id === chosen.user?.primary_email_address_id)?.email_address ??
    session.email
  return session
}

/**
 * Mints (or reuses) a Clerk session JWT. Single-flight: concurrent requests wait
 * for the same token instead of minting several.
 */
export async function mintToken({ force = false } = {}) {
  const session = await loadSession()
  assertActive(session)
  if (!force && session.access && session.expires > Date.now() + tokenRefreshSkewMs) return session.access
  if (tokenFlights.has(session)) return tokenFlights.get(session)

  const pending = (async () => {
    try {
      if (!session.sessionId) await ensureSessionIdentity(session)
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await veneziaFetch(
          `${clerkBase}/v1/client/sessions/${encodeURIComponent(session.sessionId)}/tokens${clerkVersion}`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: 'organization_id=&tab_state=focused&force_origin=true',
            signal: AbortSignal.timeout(Math.min(requestTimeoutMs, 15000)),
          },
          session,
        )
        if (response.status === 401 && attempt === 0) {
          discard(response.body)
          await ensureSessionIdentity(session)
          continue
        }
        if (!response.ok) return await identityFailure(response, 'token')
        const { jwt } = await response.json()
        assertActive(session)
        const claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'))
        if (claims.sub && session.uid && claims.sub !== session.uid) {
          throw new SignInError('the signed-in account changed; sign in again')
        }
        session.access = jwt
        session.expires = claims.exp * 1000
        await saveSession(session)
        return jwt
      }
      throw new Error('could not mint a Venice session token')
    } finally {
      tokenFlights.delete(session)
    }
  })()

  tokenFlights.set(session, pending)
  return pending
}

async function requestAttestation(headers, session) {
  const response = await veneziaFetch(`${apiBase}/api/app/user/client_attestation/mint`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ env: {} }),
    signal: AbortSignal.timeout(Math.min(requestTimeoutMs, 15000)),
  }, session)
  if (!response.ok) {
    discard(response.body)
    if (response.status === 429) {
      throw Object.assign(new SignInError('Venice rate limit', 'attestation', 429), {
        retryAfter: response.headers.get('retry-after'),
      })
    }
    return null
  }
  const data = await response.json().catch(error => {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') throw error
    return null
  })
  return data?.token || null
}

/** Burst requests need one preparation, but still generate independent answers. */
async function attestationToken(session, headers, signal) {
  signal.throwIfAborted()
  let entry = attestations.get(session)
  if (entry?.expires > Date.now()) return entry.value
  if (!entry?.pending) {
    entry = {}
    entry.pending = requestAttestation(headers, session).then(value => {
      if (value) {
        entry.value = value
        entry.expires = Date.now() + attestationTtlMs
      }
      return value
    }).finally(() => {
      entry.pending = null
      if (!entry.value) attestations.delete(session)
    })
    attestations.set(session, entry)
  }
  return waitForResult(entry.pending, signal)
}

/**
 * A `FormData` as bytes plus its `multipart/form-data; boundary=…` type. curl
 * reads the body from stdin, so the multipart encoding is done here, by the
 * same encoder `fetch()` uses.
 */
export async function multipartBody(form) {
  const request = new Request('http://localhost/', { method: 'POST', body: form })
  return { body: Buffer.from(await request.arrayBuffer()), contentType: request.headers.get('content-type') }
}

// The public API lists limits but cannot establish web-plan eligibility.
// Only accept an explicit free flag on the matching resource itself.
export function catalogueAvailability(catalogue, id) {
  const models = catalogue?.text?.models
  if (!Array.isArray(models) || !id) return 'unknown'
  const matches = models.filter(model => model?.id === id)
  if (!matches.length) return 'not_listed'
  const active = matches.filter(model => model.active === true)
  if (!active.length) return matches.every(model => model.active === false) ? 'inactive' : 'unknown'
  if (active.some(model => model.usesCredits === false)) return 'free'
  return active.every(model => model.usesCredits === true) ? 'credits_required' : 'unknown'
}

export function freeInCatalogue(catalogue, id) {
  return catalogueAvailability(catalogue, id) === 'free'
}

/** Refresh the local catalogue with active no-credit models from Venice Chat. */
export async function refreshFreeModels() {
  const session = await loadSession()
  const jwt = await mintToken()
  const headers = {
    authorization: `Bearer ${jwt}`,
    'content-type': 'application/json',
    'x-venice-middleface-version': middlefaceVersion,
  }
  const attestation = await requestAttestation(headers, session)
  if (attestation) headers['x-venice-client-attestation'] = attestation
  const response = await veneziaFetch(apiBase + '/api/app/models', { headers }, session)
  if (!response.ok) return 0
  const catalogue = await response.json()
  const models = catalogue?.text?.models
  if (!Array.isArray(models)) return 0
  let added = 0
  for (const source of models) {
    if (!source?.id || source.active === false || source.usesCredits !== false || MODELS[source.id]) continue
    const image = source.kind === 'image' || source.type === 'image' || source.category === 'image'
    MODELS[source.id] = image
      ? { name: source.name ?? source.id, kind: 'image', promptLimit: 7500, divisor: 8, steps: 8 }
      : { name: source.name ?? source.id, context: source.contextLength ?? source.context_length ?? 128000, window: 32000, output: 16384, reasoning: !!source.reasoning, vision: !!source.vision }
    added++
  }
  return added
}

// Plans and model eligibility can change during a session. Share only an
// in-flight catalogue request, never a previous positive result. Each caller
// checks its own abort signal before sending, independently of its neighbours.
const catalogueFlights = new WeakMap()
async function readCatalogue(headers, session) {
  const response = await veneziaFetch(apiBase + '/api/app/models', {
    headers: { authorization: headers.authorization },
    signal: AbortSignal.timeout(Math.min(requestTimeoutMs, 15000)),
  }, session)
  if (!response.ok) return identityFailure(response, 'catalogue')
  return response.json()
}

async function verifyFreeModel(session, id, headers, signal) {
  signal.throwIfAborted()
  let flight = catalogueFlights.get(session)
  if (!flight) {
    flight = readCatalogue(headers, session).finally(() => catalogueFlights.delete(session))
    catalogueFlights.set(session, flight)
  }
  const catalogue = await waitForResult(flight, signal)
  signal.throwIfAborted()
  const availability = catalogueAvailability(catalogue, id)
  if (availability !== 'free') {
    const error = new SignInError('Free web access is unavailable for ' + id + '. No generation sent.', 'model_availability', 403)
    error.availability = availability
    throw error
  }
}

/**
 * Calls the web inference endpoint, retrying once with a freshly minted token on
 * 401 (a rotated or revoked session).
 *
 * `files` (`{ mediaId, mimeType, data }`) turn the request into the multipart
 * form the web client sends with images: the JSON body in `request` and every
 * image in its own `media.<media_id>` field (docs/PROTOCOL.md §2b).
 */
export async function upstreamChat(body, route = INFERENCE_PATH, signal, files = []) {
  const session = await loadSession()
  const timeout = signal ? AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]) : AbortSignal.timeout(requestTimeoutMs)

  // A server-owned request may already have a cached serialization from
  // diagnostics; otherwise keep direct callers safe if they mutate and reuse it.
  let payload = serializeRequest(body)
  let contentType = 'application/json'
  if (files.length) {
    const form = new FormData()
    form.append('request', payload)
    for (const file of files) form.append(`media.${file.mediaId}`, new Blob([file.data], { type: file.mimeType }), 'image')
    ;({ body: payload, contentType } = await multipartBody(form))
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    timeout.throwIfAborted()
    const access = await waitForResult(mintToken({ force: attempt > 0 }), timeout)
    assertActive(session)
    const headers = {
      authorization: `Bearer ${access}`,
      'content-type': contentType,
      // no `accept: text/event-stream`: Cloudflare blocks the route with it, and
      // the backend streams SSE without it anyway
      'x-venice-middleface-version': middlefaceVersion,
      'x-venice-request-timestamp-ms': String(Date.now()),
    }
    // For V4.1 Flash, use the actual inference response for access and quota.
    // An unrelated catalogue lookup used to break healthy multi-step runs.
    if (route !== AGENT_IMAGE_PATH && !FLASH_41_MODEL_IDS.includes(body.modelId)) {
      try {
        await verifyFreeModel(session, body.modelId, headers, timeout)
      } catch (error) {
        // A stale token can fail on the catalogue read before inference.
        if (error.status === 401 && attempt === 0) continue
        throw error
      }
    }
    if (route.startsWith('/api/inference/')) {
      const token = await attestationToken(session, headers, timeout)
      if (token) headers['x-venice-client-attestation'] = token
    }
    timeout.throwIfAborted()
    assertActive(session)
    const response = await veneziaFetch(apiBase + route, {
      method: 'POST',
      headers,
      body: payload,
      signal: timeout,
    }, session)
    if (response.status === 401 && attempt === 0) {
      discard(response.body)
      continue
    }
    return response
  }
  throw new Error('Venice request failed')
}

/** Small health probe used by `doctor` and `/health`. */
export async function probeAccount() {
  const session = await loadSession()
  await ensureSessionIdentity(session)
  return { email: session.email, uid: session.uid, sessionId: session.sessionId }
}

export { AGENT_IMAGE_PATH, INFERENCE_PATH }
