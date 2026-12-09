import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import OpenAI from 'openai';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_LLM_CONFIG_PATH = path.resolve(__dirname, '../../config/llm.json');

let cachedLlmConfig = null;

/**
 * Load and cache LLM provider, tier, and role configuration from config/llm.json.
 * @param {string} [configPath]
 */
export function loadLlmConfig(configPath = DEFAULT_LLM_CONFIG_PATH) {
  if (!cachedLlmConfig || configPath !== DEFAULT_LLM_CONFIG_PATH) {
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (configPath !== DEFAULT_LLM_CONFIG_PATH) return parsed;
    cachedLlmConfig = parsed;
  }
  return cachedLlmConfig;
}

/**
 * Reset cached LLM config (for tests or after editing config/llm.json).
 */
export function resetLlmConfig() {
  cachedLlmConfig = null;
}

/**
 * Return provider metadata from config/llm.json.
 * @param {string} provider
 * @param {ReturnType<typeof loadLlmConfig>} [llmConfig]
 */
export function getProviderConfig(provider, llmConfig = loadLlmConfig()) {
  const cfg = llmConfig?.providers?.[provider];
  if (!cfg) {
    throw new Error(`Unknown LLM provider: ${provider}`);
  }
  return cfg;
}

/**
 * Create an OpenAI-compatible SDK client for a provider and API key.
 * Sets maxRetries=0 so the router/keypool controls 429 cooldowns and fallback.
 * @param {string} provider
 * @param {string} apiKey
 * @param {{ baseUrl?: string, timeoutMs?: number, maxRetries?: number, llmConfig?: any }} [options]
 */
export function createProviderClient(provider, apiKey, options = {}) {
  if (!apiKey || typeof apiKey !== 'string') {
    throw new Error(`API key is required for provider ${provider}`);
  }
  const providerCfg = options.baseUrl ? { baseUrl: options.baseUrl } : getProviderConfig(provider, options.llmConfig);
  const clientOpts = {
    apiKey,
    baseURL: providerCfg.baseUrl,
    timeout: options.timeoutMs ?? 25_000,
    maxRetries: options.maxRetries ?? 0,
  };
  if (provider === 'openrouter') {
    clientOpts.defaultHeaders = {
      'HTTP-Referer': 'https://phage.local',
      'X-Title': 'Phage QA',
    };
  }
  return new OpenAI(clientOpts);
}

/**
 * Build OpenAI chat messages, supporting optional multimodal images.
 * @param {{ system?: string, user: string, images?: Array<string | { url?: string, base64?: string, mimeType?: string }> }} params
 */
export function buildChatMessages({ system = '', user, images = [] }) {
  const messages = [];
  if (system && String(system).trim()) {
    messages.push({ role: 'system', content: String(system) });
  }
  if (Array.isArray(images) && images.length > 0) {
    const parts = [{ type: 'text', text: String(user ?? '') }];
    for (const img of images) {
      const url =
        typeof img === 'string'
          ? img
          : img?.url || `data:${img?.mimeType || 'image/png'};base64,${img?.base64 || ''}`;
      parts.push({ type: 'image_url', image_url: { url } });
    }
    messages.push({ role: 'user', content: parts });
  } else {
    messages.push({ role: 'user', content: String(user ?? '') });
  }
  return messages;
}

/**
 * Extract plain text from an OpenAI chat completion response.
 * @param {any} completion
 * @returns {string}
 */
export function extractMessageText(completion) {
  const content = completion?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : part?.text || ''))
      .join('');
  }
  return '';
}

/**
 * Fetch available model IDs from a provider's GET /models endpoint.
 * @param {string} provider
 * @param {string} apiKey
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<string[]>}
 */
export async function listProviderModels(provider, apiKey, options = {}) {
  const client = createProviderClient(provider, apiKey, options);
  const page = await client.models.list();
  const ids = [];
  for await (const model of page) {
    if (model?.id) ids.push(String(model.id));
  }
  return [...new Set(ids)].sort();
}
