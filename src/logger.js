const LEVELS = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const SENSITIVE_KEY_RE =
  /^(password|pass|passwd|secret|token|api[-_]?key|authorization|cookie|set-cookie|app_secret|access_passcode|database_url)$/i;

const SECRET_VALUE_PATTERNS = [
  [/\b(gsk_[A-Za-z0-9_-]{8,})\b/g, '[REDACTED]'],
  [/\b(sk-[A-Za-z0-9_-]{8,})\b/g, '[REDACTED]'],
  [/\b(nvapi-[A-Za-z0-9_-]{8,})\b/g, '[REDACTED]'],
  [/\b(AIza[0-9A-Za-z_-]{12,})\b/g, '[REDACTED]'],
  [/\b(AKIA[0-9A-Z]{12,})\b/g, '[REDACTED]'],
  [/\b(ghp_[A-Za-z0-9]{12,})\b/g, '[REDACTED]'],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]'],
  [/(postgres(?:ql)?:\/\/[^:\s]+:)[^@\s]+(@)/gi, '$1[REDACTED]$2'],
];

/**
 * Default redaction pass used until a dedicated redactor (Phase 1) is hooked in.
 * @param {unknown} value
 * @returns {unknown}
 */
export function defaultRedact(value) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    let out = value;
    for (const [pattern, replacement] of SECRET_VALUE_PATTERNS) {
      out = out.replace(pattern, replacement);
    }
    return out;
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: defaultRedact(value.message),
      ...(value.code ? { code: value.code } : {}),
    };
  }
  if (Array.isArray(value)) {
    return value.map((item) => defaultRedact(item));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = defaultRedact(v);
      }
    }
    return out;
  }
  return value;
}

let activeRedactor = defaultRedact;

/**
 * Register a global redaction hook (e.g., vault-aware redactor in Phase 1).
 * @param {(value: unknown) => unknown} fn
 */
export function setRedactor(fn) {
  if (typeof fn !== 'function') {
    throw new TypeError('Redactor must be a function');
  }
  activeRedactor = fn;
}

/**
 * Reset the global redactor back to defaultRedact.
 */
export function resetRedactor() {
  activeRedactor = defaultRedact;
}

/**
 * Create a structured JSON logger with redaction and run-id support.
 * @param {{
 *   level?: 'debug' | 'info' | 'warn' | 'error',
 *   runId?: string,
 *   bindings?: Record<string, unknown>,
 *   redact?: (value: unknown) => unknown,
 *   sink?: (line: string) => void
 * }} [options]
 */
export function createLogger(options = {}) {
  const minLevelName = options.level && LEVELS[options.level] ? options.level : 'info';
  const minLevel = LEVELS[minLevelName];
  const baseBindings = {
    ...(options.bindings || {}),
    ...(options.runId ? { runId: options.runId } : {}),
  };
  const sink = options.sink || ((line) => process.stdout.write(line));
  const customRedact = options.redact;

  function applyRedact(value) {
    const redactor = customRedact || activeRedactor;
    return redactor(value);
  }

  function write(level, message, meta) {
    if (LEVELS[level] < minLevel) return;
    const safeBindings = applyRedact(baseBindings);
    const safeMeta =
      meta && typeof meta === 'object' ? applyRedact(meta) : undefined;
    const entry = {
      ts: new Date().toISOString(),
      level,
      msg: applyRedact(String(message)),
      ...(safeBindings && typeof safeBindings === 'object' ? safeBindings : {}),
      ...(safeMeta && typeof safeMeta === 'object' ? safeMeta : {}),
    };
    entry.ts = new Date().toISOString();
    entry.level = level;
    entry.msg = applyRedact(String(message));

    sink(`${JSON.stringify(entry)}\n`);
  }

  return {
    debug(msg, meta) {
      write('debug', msg, meta);
    },
    info(msg, meta) {
      write('info', msg, meta);
    },
    warn(msg, meta) {
      write('warn', msg, meta);
    },
    error(msg, meta) {
      write('error', msg, meta);
    },
    child(childBindings = {}) {
      return createLogger({
        level: minLevelName,
        bindings: { ...baseBindings, ...childBindings },
        redact: customRedact,
        sink,
      });
    },
  };
}

export const logger = createLogger();
