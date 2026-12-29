/**
 * Conservative classic-route XML tool-call sieve.
 *
 * The parser is terminal-only: complete calls are held until result(), and
 * malformed/truncated input never releases a call. It is intentionally a small
 * grammar, not a general XML parser. Schema/allow-list validation is repeated
 * by emulate.mjs' inspectCalls() gate.
 */

const OPEN_PREFIX = '<tool_call'
const CLOSE = '</tool_call>'
const MAX_XML_BUFFER = 256 * 1024
// Candidate tags are recognized broadly, then validated by the exact NAME
// grammar below. This lets a line-start malformed `<tool_call ...>` fail closed
// instead of leaking as ordinary answer text, while inline prose is still
// rejected by the context gate.
const OPEN_PREFIX_RE = /<tool_call(?=\s|>)/gi
const NAME = /^<tool_call\s+name\s*=\s*(["'])([A-Za-z0-9._:-]{1,64})\1\s*>$/i
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function partialPrefix(value, prefix = OPEN_PREFIX) {
  for (let length = Math.min(value.length, prefix.length); length > 0; length--) {
    if (prefix.startsWith(value.slice(-length))) return length
  }
  return 0
}

// A valid opening tag may be split after the complete `<tool_call` prefix,
// while its `name=` attribute is still being streamed. Retain that suffix too;
// otherwise the next chunk starts after `pos` and the call can never be seen.
function pendingOpeningLength(value) {
  const start = value.lastIndexOf(OPEN_PREFIX)
  if (start >= 0 && !value.slice(start).includes('>')) return value.length - start
  return partialPrefix(value)
}

function codeContext(source, index, completedRanges = []) {
  const before = source.slice(0, index)
  // Completed tool-call spans are opaque JSON/XML data. Mask their non-newline
  // bytes so quotes, backticks and CDATA markers inside arguments cannot alter
  // prose context for a following adjacent call.
  const outside = before.split('')
  for (const range of completedRanges) {
    const end = Math.min(range.end, outside.length)
    for (let cursor = Math.max(0, range.start); cursor < end; cursor++) {
      if (outside[cursor] !== '\n') outside[cursor] = ' '
    }
  }
  const visible = outside.join('')
  const lineStart = visible.lastIndexOf('\n') + 1
  const linePrefix = visible.slice(lineStart)
  // Scan delimiters rather than counting raw quote characters. Escaped quotes
  // inside a quoted paragraph must not close that context.
  let quote = null
  let inline = false
  let fence = false
  const cdataOpen = visible.lastIndexOf('<![CDATA[')
  const cdataClose = visible.lastIndexOf(']]>')
  const cdata = cdataOpen > cdataClose
  for (let cursor = 0; cursor < visible.length; cursor++) {
    const char = visible[cursor]
    if (char === '\\') {
      cursor++
      continue
    }
    if (char === '`') {
      let run = 1
      while (visible[cursor + run] === '`') run++
      if (run >= 3) {
        fence = !fence
        inline = false
      } else if (!fence && run === 1) {
        inline = !inline
      }
      cursor += run - 1
      continue
    }
    if (fence || inline) continue
    if (quote) {
      if (char === quote) quote = null
      continue
    }
    if (char === '"') {
      quote = char
      continue
    }
    // Do not mistake contractions such as `isn't` for an open quoted span.
    if (char === "'" && !(/[A-Za-z0-9_]/.test(visible[cursor - 1] ?? '') && /[A-Za-z0-9_]/.test(visible[cursor + 1] ?? ''))) {
      quote = char
    }
  }
  return { lineBoundary: /^\s*$/.test(linePrefix), inline, quoted: !!quote, fence, cdata }
}

// Find a closing tag only outside a JSON string. This keeps a literal
// </tool_call> inside a string argument from terminating the call early.
function findClose(source, start) {
  let quoted = false
  let escaped = false
  for (let index = start; index < source.length; index++) {
    const char = source[index]
    if (quoted) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') quoted = false
      continue
    }
    if (char === '"') quoted = true
    else if (source.startsWith(CLOSE, index)) return index
  }
  return -1
}

export class XmlToolSieve {
  constructor() {
    this.source = ''
    this.pos = 0
    this.state = 'text'
    this.bodyStart = 0
    this.name = null
    this.callStart = -1
    this.completedRanges = []
    this.sawTag = false
    this.truncated = false
    this.malformed = false
    this.dropped = []
    this.calls = []
    this.finished = false
  }

  /** Feed one arbitrary stream chunk. Calls remain withheld until result(). */
  feed(chunk) {
    if (this.finished) return { text: '', calls: [] }
    const incoming = chunk == null ? '' : String(chunk)
    if (incoming.length > MAX_XML_BUFFER || this.source.length > MAX_XML_BUFFER - incoming.length) {
      this.truncated = true
      this.malformed = true
      this.state = 'done'
      this.source = ''
      this.pos = 0
      return { text: '', calls: [] }
    }
    this.source += incoming
    const text = []
    for (;;) {
      if (this.state === 'call') {
        const end = findClose(this.source, this.bodyStart)
        if (end < 0) break
        const body = this.source.slice(this.bodyStart, end).trim()
        let args
        try { args = JSON.parse(body) } catch { args = undefined }
        const callEnd = end + CLOSE.length
        if (!this.name) {
          this.malformed = true
        } else if (!isObject(args)) {
          this.dropped.push(`${this.name}: tool_call body is not valid JSON object`)
        } else {
          this.calls.push({ name: this.name, arguments: args })
          this.completedRanges.push({ start: this.callStart, end: callEnd })
        }
        this.pos = callEnd
        this.bodyStart = this.pos
        this.name = null
        this.state = 'text'
        continue
      }

      if (this.state === 'done') break
      const found = OPEN_PREFIX_RE.exec(this.source.slice(this.pos))
      const start = found ? this.pos + found.index : -1
      OPEN_PREFIX_RE.lastIndex = 0
      if (start < 0) {
        const tail = this.source.slice(this.pos)
        const keep = pendingOpeningLength(tail)
        if (keep) {
          text.push(tail.slice(0, -keep))
          this.pos = this.source.length - keep
        } else {
          text.push(tail)
          this.pos = this.source.length
        }
        break
      }

      const context = codeContext(this.source, start, this.completedRanges)
      const next = this.source[start + OPEN_PREFIX.length]
      const afterCall = this.completedRanges.some(range =>
        start >= range.end && /^\s*$/.test(this.source.slice(range.end, start)))
      // A call is a root-level XML reply: only leading whitespace or an
      // immediately adjacent completed call may precede it. This rejects tags
      // embedded in ordinary prose even when they happen to start a new line.
      const rootBoundary = this.source.slice(0, start).trim().length === 0
      const recognized = (next === ' ' || next === '\t' || next === '\n' || next === '>') &&
        (rootBoundary || afterCall) && !context.inline && !context.quoted && !context.fence && !context.cdata
      if (!recognized) {
        text.push(this.source.slice(this.pos, start + OPEN_PREFIX.length))
        this.pos = start + OPEN_PREFIX.length
        continue
      }

      const tagEnd = this.source.indexOf('>', start + OPEN_PREFIX.length)
      if (tagEnd < 0) break
      const tag = this.source.slice(start, tagEnd + 1)
      const match = NAME.exec(tag)
      text.push(this.source.slice(this.pos, start))
      this.pos = tagEnd + 1
      this.bodyStart = this.pos
      this.callStart = start
      this.name = match?.[2] ?? null
      this.sawTag = true
      this.state = 'call'
      if (!this.name) this.malformed = true
    }
    return { text: text.join(''), calls: [] }
  }

  /** Finish the stream. EOF inside a call never dispatches a call. */
  finish() {
    if (this.finished) return { text: '', calls: [] }
    this.finished = true
    if (this.state === 'call' || this.state === 'done' && this.truncated) {
      this.truncated = true
      this.malformed = true
      return { text: '', calls: [] }
    }
    const tail = this.source.slice(this.pos)
    const tagStart = tail.indexOf(OPEN_PREFIX)
    const partial = partialPrefix(tail)
    if (tagStart >= 0 || partial) {
      this.truncated = true
      this.malformed = true
      this.pos = this.source.length
      return { text: tagStart >= 0 ? tail.slice(0, tagStart) : '', calls: [] }
    }
    this.pos = this.source.length
    return { text: tail, calls: [] }
  }

  /** True when a complete, validated XML call has closed at the current stream end. */
  get complete() {
    return this.calls.length > 0 && this.state === 'text' && !this.truncated && !this.malformed &&
      this.source.slice(this.pos).trim() === ''
  }

  result() {
    const tail = this.finish()
    const calls = this.truncated || this.malformed ? [] : this.calls.splice(0)
    return {
      text: tail.text,
      calls,
      sawTag: this.sawTag,
      truncated: this.truncated,
      malformed: this.malformed,
      dropped: [...this.dropped],
    }
  }
}

export function createXmlToolSieve(options = {}) {
  return new XmlToolSieve(options)
}
