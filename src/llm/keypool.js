import { getConfig } from '../config.js';
import { loadLlmConfig } from './providers.js';

const DEFAULT_COOLDOWN_MS = 60_000;

/**
 * Parse a Retry-After header or error property into milliseconds.
 * @param {any} source Error object, headers object, or header value
 * @param {number} [defaultMs]
 * @param {() => number} [now]
 * @returns {number}
 */
export function parseRetryAfterMs(source, defaultMs = DEFAULT_COOLDOWN_MS, now = Date.now) {
  if (typeof source === 'number' && Number.isFinite(source)) {
    return Math.max(0, source);
  }
  if (source && typeof source.retryAfterMs === 'number' && Number.isFinite(source.retryAfterMs)) {
    return Math.max(0, source.retryAfterMs);
  }
  const headers = source?.headers ?? source?.response?.headers ?? source;
  let raw = null;
  if (headers && typeof headers.get === 'function') {
    raw = headers.get('retry-after');
  } else if (headers && typeof headers === 'object') {
    raw = headers['retry-after'] ?? headers['Retry-After'] ?? null;
  } else if (typeof source === 'string') {
    raw = source;
  }
  if (raw) {
    const trimmed = String(raw).trim();
    const sec = Number(trimmed);
    if (Number.isFinite(sec) && sec >= 0) {
      return Math.ceil(sec * 1000);
    }
    const ts = Date.parse(trimmed);
    if (Number.isFinite(ts)) {
      return Math.max(0, ts - now());
    }
  }
  const msg = typeof source?.message === 'string' ? source.message : typeof source === 'string' ? source : '';
  const msgMatch = msg.match(/try again in\s+([\d.]+)\s*(ms|s)\b/i);
  if (msgMatch) {
    const val = Number(msgMatch[1]);
    if (Number.isFinite(val) && val >= 0) {
      return msgMatch[2].toLowerCase() === 'ms' ? Math.ceil(val) : Math.ceil(val * 1000);
    }
  }
  return defaultMs;
}

function makeKeyResult(provider, alias, key) {
  const out = { provider, alias };
  // Non-enumerable so JSON.stringify/logging never emits the secret key.
  Object.defineProperty(out, 'key', { value: key, enumerable: false });
  return out;
}

/**
 * Create an isolated key pool managing per-key RPM token buckets, 429 cooldowns,
 * and round-robin selection across provider keys.
 * @param {{
 *   keysByProvider?: Record<string, string[]>,
 *   rpmByProvider?: Record<string, number>,
 *   now?: () => number
 * }} [options]
 */
export function createKeyPool({ keysByProvider, rpmByProvider, now = Date.now } = {}) {
  const cfg = keysByProvider ? null : getConfig();
  const llmCfg = rpmByProvider ? null : loadLlmConfig();

  const resolvedKeys = keysByProvider || {
    nvidia: cfg.nvidiaApiKeys,
    openrouter: cfg.openrouterApiKeys,
    groq: cfg.groqApiKeys,
  };
  const resolvedRpm = rpmByProvider || {
    nvidia: llmCfg.providers?.nvidia?.rpmPerKey ?? 30,
    openrouter: llmCfg.providers?.openrouter?.rpmPerKey ?? 15,
    groq: llmCfg.providers?.groq?.rpmPerKey ?? 25,
  };

  /** @type {Map<string, { cursor: number, entries: Array<any> }>} */
  const pools = new Map();
  for (const [provider, rawKeys] of Object.entries(resolvedKeys)) {
    const rpm = Math.max(1, Number(resolvedRpm[provider] ?? 20));
    const entries = (rawKeys || []).filter(Boolean).map((key, idx) => ({
      provider,
      alias: `${provider}#${idx + 1}`,
      key,
      rpm,
      tokens: rpm,
      lastRefillMs: now(),
      cooldownUntilMs: 0,
      totalCalls: 0,
      cooldownCount: 0,
    }));
    pools.set(provider, { cursor: -1, entries });
  }

  function refill(entry, currentMs) {
    const elapsed = Math.max(0, currentMs - entry.lastRefillMs);
    if (elapsed > 0) {
      entry.tokens = Math.min(entry.rpm, entry.tokens + (elapsed / 60_000) * entry.rpm);
      entry.lastRefillMs = currentMs;
    }
  }

  return {
    acquireKey(provider) {
      const state = pools.get(provider);
      if (!state || state.entries.length === 0) return null;
      const currentMs = now();
      const len = state.entries.length;

      for (let offset = 1; offset <= len; offset += 1) {
        const idx = (state.cursor + offset + len) % len;
        const entry = state.entries[idx];
        refill(entry, currentMs);
        if (currentMs >= entry.cooldownUntilMs && entry.tokens >= 1) {
          entry.tokens -= 1;
          entry.totalCalls += 1;
          state.cursor = idx;
          return makeKeyResult(provider, entry.alias, entry.key);
        }
      }
      return null;
    },

    markCooldown(provider, alias, retryAfterMs = DEFAULT_COOLDOWN_MS) {
      const state = pools.get(provider);
      if (!state) return;
      const entry = state.entries.find((e) => e.alias === alias);
      if (!entry) return;
      const duration = Math.max(0, Number(retryAfterMs) || DEFAULT_COOLDOWN_MS);
      entry.cooldownUntilMs = Math.max(entry.cooldownUntilMs, now() + duration);
      entry.cooldownCount += 1;
    },

    getKeyCount(provider) {
      return pools.get(provider)?.entries.length ?? 0;
    },

    getAllKeyValues() {
      const values = [];
      for (const state of pools.values()) {
        for (const entry of state.entries) values.push(entry.key);
      }
      return values;
    },

    getStatus() {
      const currentMs = now();
      const status = {};
      for (const [provider, state] of pools.entries()) {
        status[provider] = state.entries.map((e) => {
          refill(e, currentMs);
          return {
            alias: e.alias,
            rpm: e.rpm,
            tokens: Math.floor(e.tokens),
            coolingDown: currentMs < e.cooldownUntilMs,
            cooldownRemainingMs: Math.max(0, e.cooldownUntilMs - currentMs),
            totalCalls: e.totalCalls,
            cooldownCount: e.cooldownCount,
          };
        });
      }
      return status;
    },
  };
}

let defaultPool = null;

export function getKeyPool() {
  if (!defaultPool) {
    defaultPool = createKeyPool();
  }
  return defaultPool;
}

export function resetKeyPool(customPool = null) {
  defaultPool = customPool;
}

export function acquireKey(provider) {
  return getKeyPool().acquireKey(provider);
}

export function markCooldown(provider, alias, retryAfterMs) {
  return getKeyPool().markCooldown(provider, alias, retryAfterMs);
}
