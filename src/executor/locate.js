import { resolveSemanticLocator } from '../browser/actions.js';
import { captureSnapshot } from '../browser/snapshot.js';

const INPUT_ROLES = new Set([
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'checkbox',
  'radio',
  'switch',
  'spinbutton',
]);

const ACTION_COMPATIBLE_ROLES = new Set(['button', 'link', 'menuitem', 'tab']);

function normalizeText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function tokenSimilarity(a, b) {
  const na = normalizeText(a);
  const nb = normalizeText(b);
  if (!na || !nb) return 0;
  if (na === nb) return 0.96;
  if (nb.includes(na) || na.includes(nb)) {
    const ratio = Math.min(na.length, nb.length) / Math.max(na.length, nb.length);
    return Math.max(0.72, 0.65 + ratio * 0.25);
  }
  const ta = new Set(na.split(' '));
  const tb = new Set(nb.split(' '));
  let overlap = 0;
  for (const t of ta) {
    if (tb.has(t)) overlap += 1;
  }
  const union = new Set([...ta, ...tb]).size;
  return union > 0 ? (overlap / union) * 0.85 : 0;
}

function roleCompatibilityScore(target, entry) {
  const entryRole = String(entry?.role || '').toLowerCase();
  if (target.by === 'role') {
    const wanted = String(target.value || '').toLowerCase();
    if (entryRole === wanted) return 1.0;
    if (INPUT_ROLES.has(wanted) && INPUT_ROLES.has(entryRole)) return 0.85;
    if (ACTION_COMPATIBLE_ROLES.has(wanted) && ACTION_COMPATIBLE_ROLES.has(entryRole)) return 0.78;
    return 0;
  }
  if (target.by === 'label' || target.by === 'placeholder') {
    return INPUT_ROLES.has(entryRole) ? 1.0 : 0.4;
  }
  return 0.95;
}

/**
 * Find the best fuzzy accessible-name match for a semantic locator inside a snapshot.
 */
export function findFuzzyMatch(target, snapshot, { minScore = 0.55 } = {}) {
  if (!target || !snapshot || !Array.isArray(snapshot.refs)) return null;
  const wantedText = target.by === 'role' ? target.name || '' : target.value || '';
  let best = null;

  for (const entry of snapshot.refs) {
    const roleFactor = roleCompatibilityScore(target, entry);
    if (roleFactor <= 0) continue;

    let textScore = 0;
    if (!wantedText) {
      textScore = target.by === 'role' ? 0.8 : 0;
    } else {
      textScore = Math.max(
        tokenSimilarity(wantedText, entry.name || ''),
        tokenSimilarity(wantedText, entry.value || ''),
      );
    }

    const score = Number((textScore * roleFactor).toFixed(3));
    if (score >= minScore && (!best || score > best.score)) {
      best = { entry, score };
    }
  }

  return best;
}

async function isAttached(pwLocator, timeoutMs) {
  try {
    await pwLocator.waitFor({ state: 'attached', timeout: timeoutMs });
    return (await pwLocator.count()) > 0;
  } catch {
    return false;
  }
}

/**
 * Executor locator ladder steps 1 & 2 (no LLM):
 * 1) Exact semantic locator via Playwright
 * 2) Fuzzy accessible-name match against fresh ARIA snapshot
 */
export async function locateElement(page, target, options = {}) {
  if (!page || !target) {
    throw new TypeError('page and target locator are required');
  }
  const exactTimeoutMs = options.exactTimeoutMs ?? 1200;
  const exactLoc = resolveSemanticLocator(page, target);
  if (await isAttached(exactLoc, exactTimeoutMs)) {
    return {
      ok: true,
      strategy: 'exact',
      locator: exactLoc,
      semanticLocator: target,
      score: 1,
      snapshot: options.snapshot || null,
    };
  }

  if (options.allowFuzzy === false) {
    return {
      ok: false,
      strategy: 'none',
      locator: null,
      semanticLocator: null,
      snapshot: options.snapshot || null,
      error: `Exact locator not found: ${JSON.stringify(target)}`,
    };
  }

  const snapshot = options.snapshot || (await captureSnapshot(page));
  const fuzzy = findFuzzyMatch(target, snapshot, { minScore: options.minScore ?? 0.55 });
  if (fuzzy?.entry?.locator) {
    const fuzzyLoc = resolveSemanticLocator(page, fuzzy.entry.locator);
    if (await isAttached(fuzzyLoc, 800)) {
      return {
        ok: true,
        strategy: 'fuzzy',
        locator: fuzzyLoc,
        semanticLocator: fuzzy.entry.locator,
        matchedRef: fuzzy.entry.ref,
        score: fuzzy.score,
        snapshot,
      };
    }
  }

  if (target.by === 'role' && target.name) {
    const ciLoc = page
      .getByRole(target.value, { name: new RegExp(escapeRegExp(target.name), 'i') })
      .first();
    if (await isAttached(ciLoc, 600)) {
      const accessibleName = (await ciLoc.innerText().catch(() => ''))?.trim() || target.name;
      return {
        ok: true,
        strategy: 'fuzzy',
        locator: ciLoc,
        semanticLocator: { by: 'role', value: target.value, name: accessibleName },
        matchedRef: null,
        score: 0.75,
        snapshot,
      };
    }
  }

  return {
    ok: false,
    strategy: 'none',
    locator: null,
    semanticLocator: null,
    snapshot,
    error: `Unable to locate element: ${JSON.stringify(target)}`,
  };
}
