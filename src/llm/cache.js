import crypto from 'node:crypto';
import { getConfig } from '../config.js';
import { redact } from '../db/redact.js';
import { getLlmCache, setLlmCache } from '../db/repo.js';
import { logger } from '../logger.js';

const memoryCache = new Map();

function isDbAvailable() {
  const cfg = getConfig();
  return Boolean(String(process.env.TEST_DATABASE_URL || cfg.databaseUrl || '').trim());
}

/**
 * Compute a deterministic SHA-256 cache key for an LLM request.
 * Excludes provider/model so repeated prompts share cache across fallbacks.
 * @param {{
 *   role: string,
 *   promptVersion?: string,
 *   system?: string,
 *   user?: string,
 *   skills?: Array<{ name: string, version: string | number } | string>,
 *   images?: unknown[]
 * }} params
 * @returns {string}
 */
export function computeCacheKey({
  role,
  promptVersion = '1',
  system = '',
  user = '',
  skills = [],
  images = [],
}) {
  const skillTags = (skills || []).map((s) =>
    typeof s === 'string' ? s : `${s.name}@${s.version}`,
  );
  const payload = JSON.stringify({
    role: String(role || ''),
    promptVersion: String(promptVersion || '1'),
    system: String(system || ''),
    user: String(user || ''),
    skills: skillTags,
    images: images || [],
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

/**
 * Look up a cached response in Postgres llm_cache (or memory fallback when DB is unconfigured).
 * @param {string} hash
 * @param {{ db?: unknown, memoryStore?: Map<string, any> }} [options]
 * @returns {Promise<any | null>}
 */
export async function getCachedResponse(hash, options = {}) {
  const { db, memoryStore = memoryCache } = options;
  if (db || isDbAvailable()) {
    try {
      const row = await getLlmCache(hash, db);
      return row?.response ?? null;
    } catch (err) {
      if (db) throw err;
      logger.warn('llm_cache lookup failed; falling back to memory cache', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return memoryStore.get(hash) ?? null;
}

/**
 * Store a redacted response in Postgres llm_cache (or memory fallback when DB is unconfigured).
 * @param {string} hash
 * @param {unknown} response
 * @param {{ db?: unknown, memoryStore?: Map<string, any>, extraSecrets?: string[] }} [options]
 */
export async function setCachedResponse(hash, response, options = {}) {
  const { db, memoryStore = memoryCache, extraSecrets = [] } = options;
  const safeResponse = redact(response, extraSecrets);
  if (db || isDbAvailable()) {
    try {
      const row = await setLlmCache(hash, safeResponse, db);
      return row?.response ?? safeResponse;
    } catch (err) {
      if (db) throw err;
      logger.warn('llm_cache write failed; storing in memory cache', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  memoryStore.set(hash, safeResponse);
  return safeResponse;
}

/**
 * Clear in-memory fallback cache (for tests).
 */
export function resetMemoryCache() {
  memoryCache.clear();
}
