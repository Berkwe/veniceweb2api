// Leave ordinary requests on the original JSON.stringify path. Large tool
// catalogs often repeat generated field titles and schema author comments.
const COMPACT_ABOVE = 32 * 1024
const SCHEMA_MAPS = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas', 'dependencies'])
const SCHEMA_LISTS = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems'])
const SINGLE_SCHEMAS = new Set([
  'items', 'additionalItems', 'additionalProperties', 'unevaluatedItems', 'unevaluatedProperties',
  'contains', 'propertyNames', 'contentSchema', 'not', 'if', 'then', 'else',
])

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function redundantTitle(title, name, description) {
  if (typeof title !== 'string') return false
  if (title === description || title === name || title === '') return true
  // A common generator turns "file_path" into "File Path". Do not guess
  // whether acronyms, units or other title text are safe to remove.
  return typeof name === 'string' && /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(name) &&
    title === name.replaceAll('_', ' ').replace(/\b[a-z]/g, c => c.toUpperCase())
}

// Visit only schema-valued keywords. Instance data (including const, default,
// enum, examples and extensions) and property names are always opaque. Copy
// changed paths only, so validation still sees the client's original schema.
function compactSchema(schema, name, depth) {
  if (!isRecord(schema) || depth >= 64) return schema
  let out = schema
  for (const key of Object.keys(schema)) {
    const value = schema[key]
    if ((key === '$comment' && typeof value === 'string') ||
        (key === 'title' && redundantTitle(value, name, schema.description))) {
      if (out === schema) out = { ...schema }
      delete out[key]
      continue
    }

    let next = value
    if (SCHEMA_MAPS.has(key) && isRecord(value)) {
      for (const field of Object.keys(value)) {
        const child = compactSchema(value[field], field, depth + 1)
        if (child === value[field]) continue
        if (next === value) next = { ...value }
        next[field] = child
      }
    } else if ((SCHEMA_LISTS.has(key) || key === 'items') && Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const child = compactSchema(value[i], undefined, depth + 1)
        if (child === value[i]) continue
        if (next === value) next = value.slice()
        next[i] = child
      }
    } else if (SINGLE_SCHEMAS.has(key)) {
      next = compactSchema(value, undefined, depth + 1)
    }
    if (next !== value) {
      if (out === schema) out = { ...schema }
      out[key] = next
    }
  }
  return out
}

/** Serialize the already selected function tools for the system prompt. */
export function formatToolDefinitions(tools, { compact = true, toolChoice = 'auto' } = {}) {
  const functions = tools.map(tool => tool.function)
  const definitions = JSON.stringify(functions)
  const original = { definitions, savedChars: 0 }
  if (!compact || (toolChoice != null && toolChoice !== 'auto') || definitions.length <= COMPACT_ABOVE ||
      (!definitions.includes('"$comment":') && !definitions.includes('"title":'))) return original

  let changed = false
  const formatted = functions.map(fn => {
    if (!isRecord(fn)) return fn
    const parameters = compactSchema(fn.parameters, fn.name, 0)
    if (parameters === fn.parameters) return fn
    changed = true
    return { ...fn, parameters }
  })
  if (!changed) return original
  const result = JSON.stringify(formatted)
  return { definitions: result, savedChars: definitions.length - result.length }
}
