import { resetVaultValuesProvider, setVaultValuesProvider } from '../db/redact.js';

export const CRED_PLACEHOLDER_RE = /\{\{cred\.([a-zA-Z0-9_-]+)\.([a-zA-Z0-9_-]+)\}\}/g;

/**
 * Create an in-memory credential vault for a single run.
 * Secrets never touch Postgres or logs; prompts/steps use {{cred.role.field}}.
 */
export function createVault() {
  /** @type {Map<string, Record<string, string>>} */
  const store = new Map();

  return {
    set(role, fields) {
      const roleKey = String(role || '').trim();
      if (!roleKey) throw new TypeError('Vault role is required');
      if (!fields || typeof fields !== 'object') {
        throw new TypeError('Vault fields must be an object');
      }
      const existing = store.get(roleKey) || {};
      const next = { ...existing };
      for (const [k, v] of Object.entries(fields)) {
        if (v !== undefined && v !== null) {
          next[String(k)] = String(v);
        }
      }
      store.set(roleKey, next);
      return Object.keys(next);
    },

    get(role, field) {
      const roleMap = store.get(String(role || '').trim());
      if (!roleMap) return undefined;
      if (field === undefined) return { ...roleMap };
      return roleMap[String(field)];
    },

    has(role, field) {
      const roleMap = store.get(String(role || '').trim());
      if (!roleMap) return false;
      if (field === undefined) return Object.keys(roleMap).length > 0;
      return Object.prototype.hasOwnProperty.call(roleMap, String(field));
    },

    substitute(input, { strict = true } = {}) {
      if (typeof input !== 'string') return input;
      return input.replace(CRED_PLACEHOLDER_RE, (full, role, field) => {
        const val = store.get(role)?.[field];
        if (val === undefined) {
          if (strict) {
            throw new Error(`Missing credential in vault for ${full}`);
          }
          return full;
        }
        return val;
      });
    },

    containsPlaceholder(input) {
      if (typeof input !== 'string') return false;
      CRED_PLACEHOLDER_RE.lastIndex = 0;
      return CRED_PLACEHOLDER_RE.test(input);
    },

    listValues() {
      const values = new Set();
      for (const fields of store.values()) {
        for (const val of Object.values(fields)) {
          if (val) values.add(val);
        }
      }
      return [...values];
    },

    roles() {
      return [...store.keys()];
    },

    clear(role) {
      if (role !== undefined) {
        store.delete(String(role));
        return;
      }
      store.clear();
    },
  };
}

/**
 * Connect a run's vault to the global redactor so vault secrets are always scrubbed.
 * @param {ReturnType<typeof createVault>} vault
 * @returns {() => void}
 */
export function bindVaultRedaction(vault) {
  setVaultValuesProvider(() => vault.listValues());
  return () => resetVaultValuesProvider();
}
