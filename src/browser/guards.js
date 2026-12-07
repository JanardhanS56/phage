import { getConfig } from '../config.js';

const DESTRUCTIVE_NAME_RE =
  /\b(delete|remove|destroy|erase|purge|drop|wipe|pay|purchase|checkout|buy|place\s+order|submit\s+order|charge|subscribe|cancel\s+subscription|unsubscribe|terminate|close\s+account|deactivate|revoke|refund|transfer|send\s+money)\b/i;

export class GuardError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'GuardError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Check whether targetUrl belongs to baseOrigin (or an explicitly allowed origin).
 * @param {string} targetUrl
 * @param {string} baseOrigin
 * @param {{ allowOrigins?: string[] }} [options]
 */
export function checkOrigin(targetUrl, baseOrigin, { allowOrigins = [] } = {}) {
  let base;
  try {
    base = new URL(String(baseOrigin));
  } catch {
    return {
      allowed: false,
      origin: null,
      baseOrigin: String(baseOrigin || ''),
      reason: 'Invalid baseOrigin',
    };
  }

  let parsed;
  try {
    parsed = new URL(String(targetUrl || ''), base);
  } catch {
    return {
      allowed: false,
      origin: null,
      baseOrigin: base.origin,
      reason: 'Invalid target URL',
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      allowed: false,
      origin: parsed.origin,
      baseOrigin: base.origin,
      reason: `Blocked protocol ${parsed.protocol}`,
    };
  }

  const allowedSet = new Set([base.origin, ...allowOrigins.map((o) => new URL(o).origin)]);
  const allowed = allowedSet.has(parsed.origin);
  return {
    allowed,
    origin: parsed.origin,
    baseOrigin: base.origin,
    reason: allowed ? null : `Cross-origin target blocked (${parsed.origin} !== ${base.origin})`,
  };
}

/**
 * Assert that a target URL is within the allowed origin(s).
 */
export function assertOrigin(targetUrl, baseOrigin, options = {}) {
  const res = checkOrigin(targetUrl, baseOrigin, options);
  if (!res.allowed) {
    throw new GuardError('ORIGIN_BLOCKED', res.reason || 'Origin blocked', res);
  }
  return res;
}

/**
 * Detect whether an element/action label looks destructive (delete, pay, cancel subscription, etc.).
 * @param {string} name
 * @returns {boolean}
 */
export function isDestructiveAction(name) {
  if (!name) return false;
  return DESTRUCTIVE_NAME_RE.test(String(name));
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Create stateful safety guards for a single QA run:
 * origin allowlist, destructive-action confirm gate, action rate limit, and page/action caps.
 */
export function createRunGuards({
  baseOrigin,
  allowOrigins = [],
  allowDestructive = false,
  actionDelayMs,
  maxPages,
  maxActions,
  maxRunMs = 0,
  now = Date.now,
  sleep = defaultSleep,
} = {}) {
  const cfg = getConfig();
  const resolvedDelay = actionDelayMs ?? cfg.actionDelayMs;
  const resolvedMaxPages = maxPages ?? cfg.maxPagesPerRun;
  const resolvedMaxActions = maxActions ?? resolvedMaxPages * 15;
  const startedAt = now();
  const visitedPages = new Set();
  let actionsCount = 0;
  let lastActionAt = 0;

  function checkTimeBudget() {
    if (maxRunMs > 0 && now() - startedAt > maxRunMs) {
      throw new GuardError('RUN_TIME_EXCEEDED', `Run exceeded max duration (${maxRunMs} ms)`, {
        maxRunMs,
        elapsedMs: now() - startedAt,
      });
    }
  }

  return {
    assertOrigin(url) {
      return assertOrigin(url, baseOrigin, { allowOrigins });
    },

    checkDestructive(targetName, { override = false } = {}) {
      if (!allowDestructive && !override && isDestructiveAction(targetName)) {
        throw new GuardError(
          'DESTRUCTIVE_CONFIRM_REQUIRED',
          `Destructive action "${targetName}" requires user confirmation`,
          { needsConfirm: true, targetName },
        );
      }
    },

    recordPageVisit(url) {
      checkTimeBudget();
      assertOrigin(url, baseOrigin, { allowOrigins });
      const parsed = new URL(String(url), baseOrigin);
      const normalized = `${parsed.origin}${parsed.pathname}${parsed.search}`;
      if (!visitedPages.has(normalized) && visitedPages.size >= resolvedMaxPages) {
        throw new GuardError(
          'MAX_PAGES_EXCEEDED',
          `Max pages limit (${resolvedMaxPages}) reached`,
          { maxPages: resolvedMaxPages, visited: visitedPages.size },
        );
      }
      visitedPages.add(normalized);
      return visitedPages.size;
    },

    async beforeAction({ url = null, targetName = '', allowDestructiveOverride = false } = {}) {
      checkTimeBudget();
      if (actionsCount >= resolvedMaxActions) {
        throw new GuardError(
          'MAX_ACTIONS_EXCEEDED',
          `Max actions limit (${resolvedMaxActions}) reached`,
          { maxActions: resolvedMaxActions, actionsCount },
        );
      }
      if (url) {
        assertOrigin(url, baseOrigin, { allowOrigins });
      }
      if (targetName) {
        this.checkDestructive(targetName, { override: allowDestructiveOverride });
      }
      if (resolvedDelay > 0 && lastActionAt > 0) {
        const waitMs = resolvedDelay - (now() - lastActionAt);
        if (waitMs > 0) {
          await sleep(waitMs);
        }
      }
      actionsCount += 1;
      lastActionAt = now();
    },

    getStats() {
      return {
        pagesVisited: visitedPages.size,
        maxPages: resolvedMaxPages,
        actionsCount,
        maxActions: resolvedMaxActions,
        elapsedMs: now() - startedAt,
      };
    },
  };
}
