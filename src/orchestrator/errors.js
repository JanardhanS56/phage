import { getConfig } from '../config.js';

const TLS_ERROR_RE =
  /\b(ERR_CERT_[A-Z_]+|ERR_SSL_[A-Z_]+|CERT_HAS_EXPIRED|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE)\b|ssl alert|certificate/i;

const UNREACHABLE_ERROR_RE =
  /\b(ERR_NAME_NOT_RESOLVED|ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_CONNECTION_TIMED_OUT|ERR_ADDRESS_UNREACHABLE|ERR_INTERNET_DISCONNECTED|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|ETIMEDOUT)\b|timeout .* exceeded/i;

const BOT_BLOCK_TEXT_RE =
  /(cf-turnstile|cf-browser-verification|checking your browser before accessing|just a moment\.\.\.|verify you are human|g-recaptcha|h-captcha|bot protection|automated access.*blocked|cloudflare ray id|access denied.*waf)/i;

/**
 * Classify Playwright navigation/HTTP errors into friendly user-facing categories:
 * 'tls_error' | 'unreachable' | 'bot_blocked' | null.
 * @param {unknown} err
 * @param {{ statusCode?: number | null, title?: string, bodyText?: string, url?: string }} [ctx]
 */
export function classifyNavigationError(err, ctx = {}) {
  const msg = String(err?.message || err || '');
  const url = ctx.url || '';
  const where = url ? ` (${url})` : '';

  if (TLS_ERROR_RE.test(msg)) {
    return {
      kind: 'tls_error',
      retryable: false,
      message: `TLS/SSL certificate error connecting to target${where}: ${msg}`,
    };
  }

  if (UNREACHABLE_ERROR_RE.test(msg) || err?.name === 'TimeoutError') {
    return {
      kind: 'unreachable',
      retryable: true,
      message: `Target URL is unreachable${where}: ${msg}`,
    };
  }

  const bot = detectBotBlockSignals(ctx);
  if (bot.blocked) {
    return {
      kind: 'bot_blocked',
      retryable: false,
      message: `Target site blocked automated access (${bot.reason})${where}.`,
    };
  }

  return null;
}

/**
 * Detect anti-bot / WAF / CAPTCHA interstitials on a loaded page.
 * @param {{ statusCode?: number | null, title?: string, bodyText?: string, html?: string }} [input]
 */
export function detectBotBlockSignals({ statusCode = null, title = '', bodyText = '', html = '' } = {}) {
  const combined = `${title || ''}\n${bodyText || ''}\n${html || ''}`;
  if (statusCode === 429) {
    return { blocked: true, reason: 'HTTP 429 rate-limited by target' };
  }
  const match = combined.match(BOT_BLOCK_TEXT_RE);
  if (match) {
    return { blocked: true, reason: `anti-bot challenge (${match[0].slice(0, 40)})` };
  }
  if (statusCode === 403 && /cloudflare|akamai|perimeterx|datadome|imperva|incapsula|waf/i.test(combined)) {
    return { blocked: true, reason: 'HTTP 403 WAF/bot block' };
  }
  return { blocked: false, reason: null };
}

/**
 * Return safe non-secret LLM key availability status for UI warning banners.
 * @param {ReturnType<typeof getConfig>} [cfg]
 */
export function getMissingLlmKeysStatus(cfg = getConfig()) {
  const configuredProviders = [];
  if (Array.isArray(cfg?.nvidiaApiKeys) && cfg.nvidiaApiKeys.length > 0) {
    configuredProviders.push('nvidia');
  }
  if (Array.isArray(cfg?.openrouterApiKeys) && cfg.openrouterApiKeys.length > 0) {
    configuredProviders.push('openrouter');
  }
  if (Array.isArray(cfg?.groqApiKeys) && cfg.groqApiKeys.length > 0) {
    configuredProviders.push('groq');
  }

  const hasKeys = configuredProviders.length > 0;
  const llmMock = Boolean(cfg?.llmMock);
  const needsKeyWarning = !hasKeys && !llmMock;

  return {
    hasKeys,
    llmMock,
    configuredProviders,
    needsKeyWarning,
    message: needsKeyWarning
      ? 'No LLM API keys are configured (NVIDIA_API_KEYS, OPENROUTER_API_KEYS, or GROQ_API_KEYS). Add a key to .env or enable LLM_MOCK=1 before running AI-powered QA.'
      : null,
  };
}
