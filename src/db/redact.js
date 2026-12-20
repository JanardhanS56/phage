const CRED_PLACEHOLDER_RE = /^\{\{cred\.[a-zA-Z0-9_.-]+\}\}$/;

const SENSITIVE_KEY_RE =
  /^(password|passwd|pass|pwd|secret|app_?secret|access_?passcode|passcode|token|access_?token|refresh_?token|id_?token|api_?key|apikey|x-api-key|authorization|proxy-authorization|cookie|set-cookie|database_?url|private_?key|client_?secret|otp|pin|cvv|ssn)$/i;

const SECRET_STRING_PATTERNS = [
  [/\b(gsk_[A-Za-z0-9_-]{8,})\b/g, '[REDACTED]'],
  [/\b(sk-[A-Za-z0-9_-]{8,})\b/g, '[REDACTED]'],
  [/\b(nvapi-[A-Za-z0-9_-]{8,})\b/g, '[REDACTED]'],
  [/\b(AIza[0-9A-Za-z_-]{12,})\b/g, '[REDACTED]'],
  [/\b(AKIA[0-9A-Z]{12,})\b/g, '[REDACTED]'],
  [/\b(gh[pou]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{16,})\b/g, '[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED]'],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]'],
  [/(Basic\s+)[A-Za-z0-9+/=]{6,}/gi, '$1[REDACTED]'],
  [/(postgres(?:ql)?:\/\/[^:\s]+:)[^@\s]+(@)/gi, '$1[REDACTED]$2'],
  [/(Authorization\s*:\s*)(?!\[REDACTED\])[^\r\n]+/gi, '$1[REDACTED]'],
];

let vaultValuesProvider = null;

/**
 * Register a callback returning active secret values from the in-memory vault.
 * @param {() => string[]} fn
 */
export function setVaultValuesProvider(fn) {
  if (typeof fn !== 'function') {
    throw new TypeError('Vault values provider must be a function');
  }
  vaultValuesProvider = fn;
}

/**
 * Clear the registered vault values provider (for tests).
 */
export function resetVaultValuesProvider() {
  vaultValuesProvider = null;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectSecrets(extraSecrets) {
  const fromVault = vaultValuesProvider ? vaultValuesProvider() : [];
  const all = [...(fromVault || []), ...(extraSecrets || [])]
    .map((s) => (s === undefined || s === null ? '' : String(s)))
    .filter((s) => s.length > 0 && !CRED_PLACEHOLDER_RE.test(s));

  return [...new Set(all)].sort((a, b) => b.length - a.length);
}

const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[A-Za-z]|\\u001b\[[0-9;]*[A-Za-z]/gi;

function redactString(input, secretPatterns) {
  let out = input.replace(ANSI_ESCAPE_RE, '');
  for (const pattern of secretPatterns) {
    out = out.replace(pattern, '[REDACTED]');
  }
  for (const [pattern, replacement] of SECRET_STRING_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function redactNode(value, secretPatterns, seen) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactString(value, secretPatterns);
  if (typeof value !== 'object') return value;
  if (value instanceof Date) return new Date(value.getTime());
  if (Buffer.isBuffer(value)) return `[Buffer ${value.length} bytes]`;

  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  try {
    if (value instanceof Error) {
      const errOut = {
        name: value.name,
        message: redactString(value.message || '', secretPatterns),
      };
      if (value.code) errOut.code = value.code;
      return errOut;
    }

    if (Array.isArray(value)) {
      return value.map((item) => redactNode(item, secretPatterns, seen));
    }

    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(key)) {
        if (typeof val === 'string' && CRED_PLACEHOLDER_RE.test(val)) {
          out[key] = val;
        } else if (val !== undefined && val !== null) {
          out[key] = '[REDACTED]';
        } else {
          out[key] = val;
        }
      } else {
        out[key] = redactNode(val, secretPatterns, seen);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * Redact vault values, API keys, auth headers, connection passwords, and
 * password-like fields from strings and nested objects.
 * @template T
 * @param {T} value
 * @param {string[]} [extraSecrets]
 * @returns {T}
 */
export function redact(value, extraSecrets = []) {
  const secrets = collectSecrets(extraSecrets);
  const secretPatterns = secrets.map((s) => new RegExp(escapeRegExp(s), 'g'));
  return redactNode(value, secretPatterns, new WeakSet());
}
