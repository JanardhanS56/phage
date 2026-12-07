import { redact } from '../db/redact.js';

const INTERACTIVE_AND_HEADING_ROLES = new Set([
  'heading',
  'link',
  'button',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'option',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'slider',
  'spinbutton',
]);

const DEFAULT_TAG_BY_ROLE = {
  link: 'a',
  button: 'button',
  textbox: 'input',
  searchbox: 'input',
  combobox: 'select',
  listbox: 'select',
  option: 'option',
  checkbox: 'input',
  radio: 'input',
  switch: 'input',
  slider: 'input',
  spinbutton: 'input',
};

const MAX_TEXT_EXCERPT_CHARS = 1500;

/** @type {WeakMap<object, Map<string, any>>} */
const pageRefStores = new WeakMap();

function parseAttributes(attrsRaw) {
  const state = {};
  if (!attrsRaw) return state;
  for (const flag of ['disabled', 'checked', 'selected', 'expanded', 'pressed', 'required']) {
    if (attrsRaw.includes(`[${flag}]`)) state[flag] = true;
  }
  const levelMatch = attrsRaw.match(/\[level=(\d+)\]/);
  if (levelMatch) {
    state.level = Number(levelMatch[1]);
  }
  return state;
}

function unescapeQuotes(str) {
  return str.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
}

function parseAriaSnapshot(yamlText) {
  const lines = String(yamlText || '').split(/\r?\n/);
  const occurrences = new Map();
  const parsed = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('- ')) continue;
    if (trimmed.startsWith('- /') || trimmed.startsWith('- text:')) continue;

    const match = trimmed.match(
      /^-\s+([a-z][a-z0-9_-]*)(?:\s+"((?:[^"\\]|\\.)*)")?(?:\s+((?:\[[^\]]+\]\s*)+))?(?::\s*(.*))?$/i,
    );
    if (!match) continue;

    const role = match[1].toLowerCase();
    if (!INTERACTIVE_AND_HEADING_ROLES.has(role)) continue;

    const name = match[2] !== undefined ? unescapeQuotes(match[2]) : '';
    const state = parseAttributes(match[3]);
    const rawValue = match[4] !== undefined ? match[4].trim() : undefined;

    const occKey = `${role}::${name}`;
    const nth = occurrences.get(occKey) || 0;
    occurrences.set(occKey, nth + 1);

    const ref = `e${parsed.length + 1}`;
    const defaultTag =
      role === 'heading' && state.level
        ? `h${state.level}`
        : DEFAULT_TAG_BY_ROLE[role] || role;

    const entry = {
      ref,
      role,
      name: redact(name),
      nth,
      tag: defaultTag,
      ...(rawValue !== undefined && rawValue !== '' ? { value: redact(rawValue) } : {}),
      state,
      locator: {
        by: 'role',
        value: role,
        ...(name ? { name: redact(name) } : {}),
        ...(nth > 0 ? { nth } : {}),
      },
    };
    parsed.push(entry);
  }

  return parsed;
}

function buildLocatorFromEntry(page, entry) {
  const roleOpts =
    entry.name !== ''
      ? { name: entry.name, exact: true }
      : { name: /^$/ };
  const base = page.getByRole(entry.role, roleOpts);
  return entry.nth > 0 ? base.nth(entry.nth) : base.first();
}

async function enrichEntryWithDom(page, entry) {
  if (!['textbox', 'searchbox', 'combobox', 'button', 'checkbox', 'radio'].includes(entry.role)) {
    return;
  }
  try {
    const loc = buildLocatorFromEntry(page, entry);
    const meta = await loc.evaluate((el) => ({
      tag: el.tagName ? el.tagName.toLowerCase() : null,
      type: el.getAttribute ? el.getAttribute('type') : null,
    }));
    if (meta?.tag) entry.tag = meta.tag;
    if (meta?.type && meta.type.toLowerCase() === 'password') {
      entry.inputType = 'password';
      if (entry.value !== undefined) {
        entry.value = '[REDACTED]';
      }
    }
  } catch {
    // Keep heuristic default tag if element detached during navigation.
  }
}

function refIdentityKey(r) {
  return `${r.role}|${r.name}|${r.nth}`;
}

/**
 * Compute a compact diff between previous and current observation snapshots.
 */
export function computeSnapshotDiff(prevSnapshot, currSnapshot) {
  if (!prevSnapshot) return null;

  const prevMap = new Map((prevSnapshot.refs || []).map((r) => [refIdentityKey(r), r]));
  const currMap = new Map((currSnapshot.refs || []).map((r) => [refIdentityKey(r), r]));

  const added = [];
  const removed = [];
  const changed = [];

  for (const [k, currRef] of currMap.entries()) {
    const oldRef = prevMap.get(k);
    if (!oldRef) {
      added.push({ ref: currRef.ref, role: currRef.role, name: currRef.name });
      continue;
    }
    if (
      oldRef.value !== currRef.value ||
      JSON.stringify(oldRef.state) !== JSON.stringify(currRef.state)
    ) {
      changed.push({
        ref: currRef.ref,
        role: currRef.role,
        name: currRef.name,
        value: currRef.value,
        state: currRef.state,
      });
    }
  }

  for (const [k, oldRef] of prevMap.entries()) {
    if (!currMap.has(k)) {
      removed.push({ ref: oldRef.ref, role: oldRef.role, name: oldRef.name });
    }
  }

  return {
    urlChanged: prevSnapshot.url !== currSnapshot.url,
    titleChanged: prevSnapshot.title !== currSnapshot.title,
    textChanged: prevSnapshot.textExcerpt !== currSnapshot.textExcerpt,
    added,
    removed,
    changed,
  };
}

/**
 * Capture a compact Observation from a Playwright Page using its ARIA snapshot.
 * Stores the ref map on the page so resolveRef(page, ref) works directly.
 */
export async function captureSnapshot(page, prevSnapshot = null, options = {}) {
  const maxTextChars = options.maxTextChars ?? MAX_TEXT_EXCERPT_CHARS;
  const url = redact(page.url());
  const title = redact(await page.title().catch(() => ''));
  const ariaRaw = await page.locator('body').ariaSnapshot().catch(() => '');
  const refs = parseAriaSnapshot(ariaRaw);

  await Promise.all(refs.map((entry) => enrichEntryWithDom(page, entry)));

  const rawText = await page.locator('body').innerText().catch(() => '');
  const normalizedText = String(rawText || '').replace(/\s+/g, ' ').trim();
  const textExcerpt = redact(normalizedText.slice(0, maxTextChars));

  const refMap = new Map(refs.map((r) => [r.ref, r]));
  pageRefStores.set(page, refMap);

  const snapshot = {
    url,
    title,
    refs,
    textExcerpt,
    diff: null,
  };
  snapshot.diff = computeSnapshotDiff(prevSnapshot, snapshot);
  return snapshot;
}

/**
 * Resolve an ephemeral ref (e.g. 'e1') back into a Playwright Locator.
 * @param {import('playwright').Page} page
 * @param {string} ref
 * @param {{ refs?: Array<any> }} [snapshot]
 */
export function resolveRef(page, ref, snapshot = null) {
  let entry = null;
  if (snapshot?.refs) {
    entry = snapshot.refs.find((r) => r.ref === ref) || null;
  } else {
    entry = pageRefStores.get(page)?.get(ref) || null;
  }
  if (!entry) {
    throw new Error(`Unknown snapshot ref "${ref}". Capture a fresh snapshot first.`);
  }
  return buildLocatorFromEntry(page, entry);
}

/**
 * Return the stored metadata entry (including semantic locator) for a snapshot ref.
 */
export function getRefEntry(page, ref, snapshot = null) {
  if (snapshot?.refs) {
    return snapshot.refs.find((r) => r.ref === ref) || null;
  }
  return pageRefStores.get(page)?.get(ref) || null;
}
