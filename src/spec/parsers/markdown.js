import { isGherkin, parseGherkin } from './gherkin.js';
import { isUserStories, parseUserStories } from './user-stories.js';

const BULLET_OR_REQ_RE =
  /^(?:[-*+]|\d+\.)\s+(?:\[[ xX]\]\s*)?(.+)$|^(?:REQ-\d+|R\d+)\s*[:.-]\s*(.+)$/i;

/**
 * Parse Markdown specifications with headings and bullet/numbered requirements.
 * Falls back to { structured: false } for unstructured prose so normalize.js can use an LLM.
 * @param {string} rawText
 */
export function parseMarkdown(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return { structured: false, items: [] };

  if (isGherkin(text)) {
    const items = parseGherkin(text);
    return { structured: items.length > 0, items };
  }
  if (isUserStories(text)) {
    const items = parseUserStories(text);
    return { structured: items.length > 0, items };
  }

  const lines = text.split(/\r?\n/);
  const stack = [];
  const items = [];
  let inCodeFence = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith('```')) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence || !line) continue;

    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const title = headingMatch[2].trim();
      while (stack.length >= level) stack.pop();
      stack.push(title);
      continue;
    }

    const itemMatch = line.match(BULLET_OR_REQ_RE);
    if (itemMatch) {
      const reqText = (itemMatch[1] || itemMatch[2] || '').replace(/`+/g, '`').trim();
      if (reqText.length >= 4) {
        items.push({
          text: reqText,
          section: stack.join(' > ') || undefined,
          source: 'spec',
          confidence: 0.9,
        });
      }
    }
  }

  return { structured: items.length > 0, items };
}
