#!/usr/bin/env node
/** Register the local proxy in OpenCode V2 without replacing other providers. */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { port, providerID } from './lib/config.mjs'
import { DEFAULT_MODEL, DEFAULT_SMALL_MODEL, MODELS, modelIds, openCodeLimit } from './lib/models.mjs'
import { checkBaseURL, configuredEndpoint, configPaths, editConfig, parseConfig } from './lib/opencode-config.mjs'
import { log, warn } from './lib/log.mjs'

const args = process.argv.slice(2)
function option(name) {
  const index = args.findIndex(arg => arg === name || arg.startsWith(name + '='))
  if (index < 0) return
  const value = args[index] === name ? args[index + 1] : args[index].slice(name.length + 1)
  if (!value || value.startsWith('--')) throw new Error(name + ' requires a value')
  return value
}
const explicit = option('--base-url')
if (explicit) checkBaseURL(explicit)
const remove = args.includes('--remove')
const provider = {
  name: 'Venice Web (unlimited)',
  package: '@opencode/ai/providers/openai-compatible',
  models: Object.fromEntries(modelIds.map((id) => {
    const model = MODELS[id]
    return [id, {
      name: model.name,
      capabilities: {
        tools: true,
        input: model.vision ? ['text', 'image'] : ['text'],
        output: ['text'],
        reasoning: { supported: model.reasoning },
      },
      compatibility: { reasoningField: 'reasoning_content' },
      limit: openCodeLimit(model),
    }]
  })),
}

// Validate all files before writing any, so a broken higher-priority JSONC
// document cannot leave a half-updated global provider configuration.
const sources = configPaths(option('--config')).map((file) => {
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '{}\n'
  const config = parseConfig(text)
  const endpoint = remove || explicit ? undefined : configuredEndpoint(config, providerID)
  return { file, config, text, endpoint }
})
// Do not let a second file with no URL shadow the user's remote endpoint.
// Preserve distinct existing endpoints unless explicitly asked to replace them.
const fallback = sources.findLast(source => source.endpoint)?.endpoint ?? `http://127.0.0.1:${port}/v1`
const updates = sources.map(({ file, config, text, endpoint }) => {
  const set = (keys, value) => { text = editConfig(text, keys, value) }
  set(['provider', providerID], undefined)
  if (config.provider && Object.keys(config.provider).every((id) => id === providerID)) set(['provider'], undefined)
  if (remove) {
    set(['providers', providerID], undefined)
    if (String(config.model ?? '').startsWith(`${providerID}/`)) set(['model'], undefined)
    if (String(config.small_model ?? '').startsWith(`${providerID}/`)) set(['small_model'], undefined)
    if (String(config.agents?.title?.model ?? '').startsWith(`${providerID}/`)) set(['agents', 'title', 'model'], undefined)
  } else {
    if (!config.$schema) set(['$schema'], 'https://opencode.ai/config.json')
    const baseURL = explicit ?? endpoint ?? fallback
    checkBaseURL(baseURL)
    const saved = config.providers?.[providerID]?.settings ?? config.provider?.[providerID]?.options
    // Endpoint-specific options must stay with their original destination.
    const settings = saved?.baseURL === baseURL ? { apiKey: providerID, ...saved } : { baseURL, apiKey: providerID }
    set(['providers', providerID], { ...provider, settings })
    if (args.includes('--default')) {
      set(['model'], `${providerID}/${DEFAULT_MODEL}`)
      set(['agents', 'title', 'model'], `${providerID}/${DEFAULT_SMALL_MODEL}`)
    }
  }
  parseConfig(text)
  return { file, text }
})

for (const { file, text } of updates) {
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, text.endsWith('\n') ? text : `${text}\n`, { flag: 'wx', mode: 0o600 })
    renameSync(tmp, file)
  } finally {
    rmSync(tmp, { force: true })
  }
  log(`updated ${file} - provider "${providerID}" ${args.includes('--remove') ? 'removed' : `with ${modelIds.length} chat models`}`)
}
if (args.includes('--default')) log(`default model: ${providerID}/${DEFAULT_MODEL}`)
if (!args.includes('--remove')) warn('OpenCode reloads config automatically. If a model is hidden, enable it in Settings > Models.')
