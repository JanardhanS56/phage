import { isGherkin, parseGherkin } from './gherkin.js';
import { isUserStories, parseUserStories } from './user-stories.js';

const STRUCTURED_LINE_RE =
  /^(?:[-*•]|\d+[.)])\s+(.+)$|^(?:REQ-\d+|R\d+)\s*[:.-]\s*(.+)$/i;

/**
 * Attempt deterministic parsing of plain/pasted text (Gherkin, user stories, or bulleted lists).
 * Returns { structured: false } when text is unstructured prose needing the spec_normalizer LLM.
 * @param {string} rawText
 */
export function parseStructuredText(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return { format: 'none', structured: true, items: [] };

  if (isGherkin(text)) {
    const items = parseGherkin(text);
    if (items.length > 0) return { format: 'gherkin', structured: true, items };
  }

  if (isUserStories(text)) {
    const items = parseUserStories(text);
    if (items.length > 0) return { format: 'user_stories', structured: true, items };
  }

  const lines = text.split(/\r?\n/);
  let currentSection;
  const items = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const sectionMatch = line.match(/^([A-Z][A-Za-z0-9 &/_-]{2,40}):$/);
    if (sectionMatch) {
      currentSection = sectionMatch[1].trim();
      continue;
    }

    const m = line.match(STRUCTURED_LINE_RE);
    if (m) {
      const reqText = (m[1] || m[2] || '').trim();
      if (reqText.length >= 4) {
        items.push({
          text: reqText,
          ...(currentSection ? { section: currentSection } : {}),
          source: 'spec',
          confidence: 0.88,
        });
      }
    }
  }

  // Only treat plain text as structured if bullets/REQ lines cover the input (not mixed prose).
  const nonEmptyLines = lines.filter((l) => l.trim().length > 0).length;
  if (items.length >= 2 || (items.length === 1 && nonEmptyLines <= 2)) {
    return { format: 'txt', structured: true, items };
  }

  return { format: 'txt', structured: false, items: [] };
}
