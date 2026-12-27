/**
 * Chat catalogue and measured windows adapted from CanArslanDev c523720.
 * Limits checked against the signed-in web catalogue on 2026-12-17.
 * Only advertise image models observed to serve the requested resource.
 */
export const MODELS = {
  'deepseek-v4-1-flash-1214': { name: 'DeepSeek V4.1 Flash (1214)', context: 1000000, output: 131072, reasoning: true, vision: true },
  'deepseek-v4-1-flash-uncensored': { name: 'DeepSeek V4.1 Flash Uncensored', route: 'agent', context: 524288, window: 240000, classicWindow: 34000, output: 131072, reasoning: true, vision: true },
  'deepseek-v4-1-flash-1214-unrestricted': { name: 'DeepSeek V4.1 Flash 1214 Unrestricted', route: 'agent', context: 524288, window: 240000, classicWindow: 34000, output: 131072, reasoning: true, vision: true },
  'z-ai-glm-5-3-flash': { name: 'GLM 5.3 Flash', route: 'agent', context: 1048576, window: 400000, output: 131072, reasoning: true, vision: true },
  'qwen-3-8-27b': { name: 'Qwen 3.8 27B', context: 262144, window: 130000, output: 65536, reasoning: true, vision: true },
  'qwen3-6-27b': { name: 'Qwen 3.6 27B', context: 256000, window: 32000, output: 65536, reasoning: true, vision: true },
  'qwen3-5-35b-a3b': { name: 'Qwen 3.5 35B A3B', context: 256000, window: 32000, output: 16384, reasoning: true, vision: true },
  'zai-org-glm-5.2': { name: 'GLM 5.2', context: 1000000, window: 240000, output: 131072, reasoning: true, vision: false },
  'zai-org-glm-4.7-app': { name: 'GLM 4.7', context: 198000, window: 32000, output: 16384, reasoning: false, vision: false },
  'olafangensan-glm-4.7-flash-heretic': { name: 'GLM 4.7 Flash Heretic', context: 200000, window: 32000, output: 24000, reasoning: true, vision: false },
  'qwen3-coder-480b-a35b-instruct-turbo': { name: 'Qwen 3 Coder 480B Turbo', context: 256000, window: 32000, output: 65536, reasoning: false, vision: false },
  'qwen3-vl-235b-a22b': { name: 'Qwen3 VL 235B', context: 128000, window: 32000, output: 16384, reasoning: false, vision: true },
  'nvidia-nemotron-3-ultra-550b-a55b': { name: 'NVIDIA Nemotron 3 Ultra', context: 256000, window: 32000, output: 32768, reasoning: true, vision: false },
  'nvidia-nemotron-3-5-lightning-30b-a3b': { name: 'NVIDIA Nemotron 3.5 Lightning 30B', context: 262144, window: 32000, output: 32768, reasoning: true, vision: false },
  'venice-uncensored-role-play': { name: 'Venice Role Play Uncensored', context: 128000, window: 32000, output: 4096, reasoning: false, vision: false },
  'venice-uncensored-1-2': { name: 'Venice Uncensored 1.2', context: 128000, window: 32000, output: 8192, reasoning: false, vision: true },
  'google-gemma-4-31b-it': { name: 'Gemma 4 31B Instruct', context: 256000, window: 32000, output: 16384, reasoning: true, vision: true },
  'google-gemma-4-26b-a4b-it': { name: 'Gemma 4 26B A4B Instruct', context: 256000, window: 32000, output: 8192, reasoning: true, vision: true },
  'aion-labs-aion-3-0': { name: 'Aion 3.0', context: 128000, window: 32000, output: 32768, reasoning: true, vision: false },
  'aion-labs-aion-3-0-mini': { name: 'Aion 3.0 Mini', context: 128000, window: 32000, output: 32768, reasoning: true, vision: false },
  'deepseek-ai-DeepSeek-V3.2': { name: 'DeepSeek V3.2', context: 160000, window: 32000, output: 32768, reasoning: true, vision: false },
  'e2ee-qwen3-8-27b': { name: 'Qwen 3.8 27B TEE', context: 262144, window: 32000, output: 8192, reasoning: true, vision: true },
  'e2ee-qwen3-6-35b-a3b': { name: 'Qwen 3.6 35B A3B FP8 TEE', context: 32000, window: 16000, output: 4096, reasoning: true, vision: false },
  'e2ee-gemma-4-26b-a4b-uncensored-p': { name: 'Gemma 4 26B A4B Uncensored TEE', context: 64000, window: 32000, output: 4096, reasoning: false, vision: false },
  'e2ee-qwen-2-5-7b-p': { name: 'Qwen 2.5 7B TEE', context: 32000, window: 6000, output: 4096, reasoning: false, vision: false },
  'e2ee-qwen3-vl-30b-a3b-p': { name: 'Qwen3 VL 30B A3B TEE', context: 128000, window: 22000, output: 4096, reasoning: false, vision: true },
  // Only free models honoured by the agent's generate_image tool. Use catalogue
  // resource IDs, not the apiModelId aliases of the superseded direct route.
  'krea-2-turbo': { name: 'Krea 2 Turbo', kind: 'image', promptLimit: 5000, divisor: 8, steps: 8 },
  'z-image-turbo': { name: 'Z-Image Turbo', kind: 'image', promptLimit: 7500, divisor: 8, steps: 8 },
  'wai-illu': { name: 'Anime (WAI)', kind: 'image', nsfw: true, hentai: true, promptLimit: 1500, divisor: 16, steps: 25 },
  'chroma': { name: 'Chroma', kind: 'image', nsfw: true, promptLimit: 7500, divisor: 8, steps: 10 },
}

/** Default model, used by the installer and `sync --default`. */
export const DEFAULT_MODEL = 'deepseek-v4-1-flash-uncensored'

// Both use normal inference with the signed-in account. The web catalogue's
// credit flag varied within a single conversation for Flash 1214.
export const FLASH_41_MODEL_IDS = Object.freeze(['deepseek-v4-1-flash-1214', 'deepseek-v4-1-flash-uncensored', 'deepseek-v4-1-flash-1214-unrestricted'])

/** Cheap model for titles/summaries. */
export const DEFAULT_SMALL_MODEL = 'qwen3-5-35b-a3b'

/** Default image model, used when `/v1/images/generations` gets no known `model`. */
export const DEFAULT_IMAGE_MODEL = 'z-image-turbo'

/** Chat models only: image models cannot answer a chat turn. */
export const modelIds = Object.keys(MODELS).filter((id) => MODELS[id].kind !== 'image')

export const imageModelIds = Object.keys(MODELS).filter((id) => MODELS[id].kind === 'image')

/** Only models the free agent route actually honours. */
export const IMAGE_MODELS = Object.fromEntries(imageModelIds.map((id) => [id, MODELS[id]]))
export const EDIT_MODELS = {
  'firered-image-edit': { name: 'FireRed' },
  'qwen-edit-uncensored': { name: 'Qwen Edit Uncensored' },
}
export const DEFAULT_EDIT_MODEL = 'firered-image-edit'

export function routeFor(id, override) {
  if (override === 'agent' || override === 'classic') return override
  return MODELS[id]?.route === 'agent' ? 'agent' : 'classic'
}

/**
 * The limits OpenCode is told for a model. OpenCode compacts the conversation
 * at `context - output`, so with a measured `window` the output share is capped
 * at a fifth of it; the catalogue's full output limit would leave no room for
 * the conversation.
 */
export function openCodeLimit(model) {
  if (!model.window) return { context: model.context, output: model.output }
  return { context: model.window, output: Math.min(model.output, Math.floor(model.window / 5)) }
}

// A catalogue refresh can drop the default id; fail at import instead of on the
// first request (`unknown model` in toVeniceRequest).
if (!MODELS[DEFAULT_MODEL]) throw new Error(`DEFAULT_MODEL is not in MODELS: ${DEFAULT_MODEL}`)
if (!MODELS[DEFAULT_IMAGE_MODEL]) throw new Error(`DEFAULT_IMAGE_MODEL is not in MODELS: ${DEFAULT_IMAGE_MODEL}`)
