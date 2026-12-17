// Bound concurrent request bodies and generations per HTTP server. No waiting
// queue: an overloaded client can retry after releasing its own resources.
const DEFAULT_LIMIT = 8
const DEFAULT_HEADERS_TIMEOUT_MS = 60_000

// Cleanup must not hide a provider status or hold a slot after a timeout.
export function discard(stream, reason) {
  stream?.cancel(reason).catch(() => {})
}

// Stop waiting even if the operation is shared or ignores cancellation.
// Consume late failures and release late, unclaimed response bodies.
export async function waitForResult(pending, signal, onLate) {
  let onAbort
  const cancelled = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason)
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([cancelled, pending])
  } catch (error) {
    if (signal.aborted && onLate) Promise.resolve(pending).then(onLate, () => {})
    signal.throwIfAborted()
    throw error
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

// Bound preparation and time to upstream headers separately from the stream.
// The parent signal must still cancel an active body after the timer is gone.
export function withHeadersTimeout(send, value = process.env.VENICE_WEB_HEADERS_TIMEOUT_MS) {
  const raw = String(value ?? '').trim()
  const ms = /^\d+$/.test(raw) && Number(raw) <= 2_147_483_647 ? Number(raw) : DEFAULT_HEADERS_TIMEOUT_MS
  if (!ms) return send
  return async (body, route, signal, files) => {
    signal?.throwIfAborted()
    const deadline = new AbortController()
    const combined = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal
    const timer = setTimeout(() => {
      deadline.abort(Object.assign(new DOMException('Timed out waiting for upstream headers', 'TimeoutError'), { stage: 'headers' }))
    }, ms)
    timer.unref()
    try {
      const response = await waitForResult(send(body, route, combined, files), combined, late => discard(late?.body))
      if (combined.aborted) {
        discard(response.body)
        combined.throwIfAborted()
      }
      return response
    } finally {
      clearTimeout(timer)
    }
  }
}

export function createAdmission(value = process.env.VENICE_WEB_MAX_CONCURRENT) {
  const raw = String(value ?? '').trim()
  const limit = /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : DEFAULT_LIMIT
  let active = 0
  let rejected = 0

  function accept(res) {
    if (limit && active >= limit) {
      rejected++
      return false
    }
    active++
    // A normal finish is usually followed by close. Release this slot once.
    function release() {
      res.off('finish', release)
      res.off('close', release)
      res.off('error', release)
      active--
    }
    res.once('finish', release)
    res.once('close', release)
    res.once('error', release)
    return true
  }
  return { accept, snapshot: () => ({ active, limit, rejected }) }
}

// Accept integral delay-seconds and canonical HTTP dates only. Date.parse
// alone also accepts fractions, partial numbers and arbitrary date-like text.
function retryDelay(value, now) {
  if (!value) return 0
  const raw = value.trim()
  const date = /^\d+$/.test(raw) ? null : new Date(raw)
  if (date && date.toUTCString() !== raw) return 0
  const ms = date ? date.getTime() - now : Number(raw) * 1000
  // Keep the original upstream header, but bound the proxy's local memory
  // of a provider error to one day, even for an implausibly distant date.
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, 86_400_000) : 0
}

/** Share explicit rate limits across chat, recovery and judge calls for one model. */
export function withRetryAfter(send, now = Date.now) {
  let deadlines = new Map()
  async function chat(body, route, signal, files) {
    signal?.throwIfAborted()
    // Old responses arriving after /reload may only update their old map.
    const current = deadlines
    const key = body.modelId
    const remaining = (current.get(key) ?? 0) - now()
    if (remaining > 0) {
      return new Response(null, { status: 429, headers: { 'retry-after': String(Math.ceil(remaining / 1000)) } })
    }
    current.delete(key)
    function remember(value) {
      const received = now()
      const delay = retryDelay(value, received)
      if (delay) current.set(key, Math.max(current.get(key) ?? 0, received + delay))
    }
    try {
      const response = await send(body, route, signal, files)
      if (response.status === 429) remember(response.headers.get('retry-after'))
      return response
    } catch (error) {
      // Session preparation reports provider errors as exceptions.
      if (error?.status === 429 && typeof error.retryAfter === 'string') remember(error.retryAfter)
      throw error
    }
  }
  return { chat, reset() { deadlines = new Map() } }
}
