import assert from 'node:assert/strict'
import test from 'node:test'
import { formatToolDefinitions } from '../src/lib/tool-definitions.mjs'
import { toVeniceRequest } from '../src/lib/emulate.mjs'

const tool = (parameters, name = 'find_entries') => ({
  type: 'function', function: { name, description: 'Find entries.', strict: true, parameters },
})
const raw = tools => JSON.stringify(tools.map(t => t.function))
const large = schema => [tool(schema), tool({ description: 'x'.repeat(32768) }, 'other')]
const field = { type: 'number', $comment: 'generated', minimum: -0.75 }
const reduced = { type: 'number', minimum: -0.75 }

function firstSchema(schema) {
  const tools = large(schema)
  const before = raw(tools)
  const { definitions, savedChars } = formatToolDefinitions(tools)
  assert.equal(raw(tools), before)
  assert.equal(savedChars, before.length - definitions.length)
  const output = JSON.parse(definitions)
  assert.equal(output.length, 2)
  assert.deepEqual(output[1], tools[1].function)
  return output[0].parameters
}

test('Flash auto tools use compact prompt definitions and the original validation schema', () => {
  const tools = large({ type: 'object', properties: { page: field }, required: ['page'] })
  const messages = [{ role: 'user', content: 'search' }]
  for (const model of ['deepseek-v4-1-flash-1214', 'deepseek-v4-1-flash-uncensored']) {
    const mapped = toVeniceRequest({ model, tools, messages })
    assert.ok(mapped.savedToolChars > 0)
    assert.ok(mapped.request.systemPrompt.instructions.endsWith(formatToolDefinitions(tools).definitions))
    assert.equal(mapped.toolSchemas.get('find_entries'), tools[0].function.parameters)
    assert.equal(mapped.toolSchemas.get('find_entries').properties.page.$comment, 'generated')
    const forced = toVeniceRequest({ model, tools, messages, tool_choice: 'required' })
    assert.equal(forced.savedToolChars, 0)
    assert.ok(forced.request.systemPrompt.instructions.endsWith(raw(tools)))
  }
})

test('ordinary catalogs retain exact JSON through the inclusive size threshold', () => {
  const tools = [tool({ title: 'Find Entries', $comment: '' })]
  for (const list of [[], tools]) {
    assert.deepEqual(formatToolDefinitions(list), { definitions: raw(list), savedChars: 0 })
  }
  tools[0].function.parameters.$comment = 'x'.repeat(32768 - raw(tools).length)
  assert.equal(raw(tools).length, 32768)
  assert.deepEqual(formatToolDefinitions(tools), { definitions: raw(tools), savedChars: 0 })
  tools[0].function.parameters.$comment += 'x'
  assert.deepEqual(formatToolDefinitions(tools), { definitions: raw([tool({})]), savedChars: 32769 - raw([tool({})]).length })
})

test('disabled compaction and forced tool choices keep the selected definitions intact', () => {
  const tools = [tool({ $comment: 'x'.repeat(33000) }, 'auto')]
  for (const options of [{ compact: false }, { toolChoice: 'required' }, { toolChoice: 'none' },
    { toolChoice: { type: 'function', function: { name: 'auto' } } }]) {
    assert.deepEqual(formatToolDefinitions(tools, options), { definitions: raw(tools), savedChars: 0 })
  }
  assert.ok(formatToolDefinitions(tools, { toolChoice: 'auto' }).savedChars > 33000)
})

test('only redundant titles and string comments on actual schemas can be omitted', () => {
  const literal = { title: 'Keep', $comment: 'instance', description: 'text', properties: { field } }
  const common = {
    $schema: 'https://json-schema.org/draft/2020-12/schema', $id: 'https://example.org/a',
    $ref: '#/$defs/object', $anchor: 'node', description: 'Use only for completed entries.',
    examples: [literal], example: literal, const: literal, enum: [literal], default: literal,
    required: ['title', '$comment', 'examples', 'description'], dependentRequired: { title: ['$comment'] },
    additionalProperties: false, 'x-extension': literal,
  }
  const properties = {
    title: { title: 'Document name', description: 'Short name supplied by the user' },
    $comment: { title: 'Notes', type: 'string' },
    page_id: { title: 'Page ID', type: 'string' },
    examples: { title: 'Positive and negative examples' },
    description: { title: 'Description in Turkish', description: 'Açıklama' },
  }
  const before = { ...common, title: common.description, $comment: 'generator',
    properties: { ...properties, file_path: { title: 'File Path', ...field }, key: { title: 'key', ...field } } }
  assert.deepEqual(firstSchema(before), { ...common, properties: { ...properties, file_path: reduced, key: reduced } })
})

test('map names are data even when they collide with schema keywords or object internals', () => {
  const keys = ['$comment', 'description', 'title', 'examples', '__proto__', 'constructor', 'prototype', 'toString']
  const mapOf = v => Object.fromEntries(keys.map(k => [k, v]))
  const before = {}
  const expected = {}
  for (const key of ['properties', 'patternProperties', 'definitions', '$defs', 'dependentSchemas', 'dependencies']) {
    before[key] = mapOf(field)
    expected[key] = mapOf(reduced)
  }
  before.dependencies.other = expected.dependencies.other = ['title', '$comment']
  assert.deepEqual(firstSchema(before), expected)
  assert.equal(Object.hasOwn(Object.prototype, 'minimum'), false)
})

test('compositions, tuple items, conditionals and constraints keep their exact structure', () => {
  const before = { required: ['value'], maximum: 1.2e100, multipleOf: 0.0000001 }
  const expected = { ...before }
  for (const key of ['allOf', 'anyOf', 'oneOf', 'prefixItems', 'items']) {
    before[key] = [true, field, false, { items: field }]
    expected[key] = [true, reduced, false, { items: reduced }]
  }
  for (const key of ['if', 'then', 'else', 'not', 'propertyNames', 'contains', 'additionalItems',
    'contentSchema', 'additionalProperties', 'unevaluatedItems', 'unevaluatedProperties']) {
    before[key] = field
    expected[key] = reduced
  }
  assert.deepEqual(firstSchema(before), expected)
})

test('frozen shared objects can be compacted as schemas and preserved as literals', () => {
  const shared = Object.freeze({ ...field })
  const schema = Object.freeze({ properties: Object.freeze({ value: shared }), const: shared, examples: [shared] })
  assert.deepEqual(firstSchema(schema), { properties: { value: reduced }, const: field, examples: [field] })
  assert.deepEqual(shared, field)
})

test('malformed branches and very deep subtrees remain unchanged', () => {
  let deep = field
  for (let i = 0; i < 500; i++) deep = { items: deep }
  const schema = {
    title: { title: 'wrong type' }, $comment: [field], properties: [field], patternProperties: null,
    allOf: { oneOf: [field] }, not: [field], items: deep, dependencies: { literal: [field] },
  }
  const tools = [...large(schema), tool(null, 'nil'), tool(false, 'boolean'), tool([], 'array'), tool('text', 'string')]
  assert.deepEqual(formatToolDefinitions(tools), { definitions: raw(tools), savedChars: 0 })
})

test('large catalogs with no redundant annotations keep all functions, names, order and examples', () => {
  const tools = Array.from({ length: 60 }, (_, i) => tool({
    properties: { note: { description: 'First line\nSecond line', examples: ['a'.repeat(700)] } },
  }, 'tool_' + i))
  assert.ok(raw(tools).length > 32768)
  assert.deepEqual(formatToolDefinitions(tools), { definitions: raw(tools), savedChars: 0 })
})
