import mammoth from 'mammoth';
import { parseMarkdown } from './markdown.js';
import { parseStructuredText } from './text.js';

function unescapeMammothMarkdown(text) {
  return String(text || '').replace(/\\([\\*_+.\-!#[\]()])/g, '$1').trim();
}

/**
 * Extract Markdown/text from a .docx buffer using mammoth and attempt
 * deterministic structured parsing before falling back to spec_normalizer.
 * @param {Buffer} buffer
 */
export async function parseDocx(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { rawText: '', structured: true, items: [] };
  }

  const mdResult = await mammoth.convertToMarkdown({ buffer });
  let rawText = unescapeMammothMarkdown(mdResult?.value || '');
  if (!rawText) {
    const textResult = await mammoth.extractRawText({ buffer });
    rawText = String(textResult?.value || '').trim();
  }

  if (!rawText) {
    return { rawText: '', structured: true, items: [] };
  }

  const md = parseMarkdown(rawText);
  if (md.structured && md.items.length > 0) {
    return { rawText, structured: true, items: md.items };
  }

  const txt = parseStructuredText(rawText);
  if (txt.structured && txt.items.length > 0) {
    return { rawText, structured: true, items: txt.items };
  }

  return { rawText, structured: false, items: [] };
}
