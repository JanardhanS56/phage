import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { parseMarkdown } from './markdown.js';
import { parseStructuredText } from './text.js';

function reconstructPageText(items) {
  const lines = [];
  let currentLine = '';
  let lastY = null;

  for (const item of items || []) {
    const str = typeof item?.str === 'string' ? item.str : '';
    const y = Array.isArray(item?.transform) ? item.transform[5] : null;
    if (lastY !== null && y !== null && Math.abs(y - lastY) > 3) {
      if (currentLine.trim()) lines.push(currentLine.trim());
      currentLine = '';
    }
    if (str) {
      currentLine += currentLine && !currentLine.endsWith(' ') && !str.startsWith(' ') ? ` ${str}` : str;
    }
    if (item?.hasEOL) {
      if (currentLine.trim()) lines.push(currentLine.trim());
      currentLine = '';
    }
    if (y !== null) lastY = y;
  }

  if (currentLine.trim()) lines.push(currentLine.trim());
  return lines.join('\n');
}

/**
 * Extract text from a PDF buffer using pdfjs-dist and attempt deterministic
 * structured parsing before falling back to spec_normalizer.
 * @param {Buffer | Uint8Array} input
 */
export async function parsePdf(input) {
  const data = input instanceof Uint8Array ? new Uint8Array(input) : new Uint8Array(Buffer.from(input || ''));
  if (data.byteLength === 0) {
    return { rawText: '', pageCount: 0, structured: true, items: [] };
  }

  const loadingTask = pdfjsLib.getDocument({
    data,
    useWorkerFetch: false,
    isEvalSupported: false,
    useSystemFonts: true,
    verbosity: pdfjsLib.VerbosityLevel?.ERRORS ?? 0,
  });

  const doc = await loadingTask.promise;
  try {
    const pageTexts = [];
    for (let i = 1; i <= doc.numPages; i += 1) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      const text = reconstructPageText(content.items);
      if (text) pageTexts.push(text);
    }

    const rawText = pageTexts.join('\n\n').trim();
    if (!rawText) {
      return { rawText: '', pageCount: doc.numPages, structured: true, items: [] };
    }

    const md = parseMarkdown(rawText);
    if (md.structured && md.items.length > 0) {
      return { rawText, pageCount: doc.numPages, structured: true, items: md.items };
    }

    const txt = parseStructuredText(rawText);
    if (txt.structured && txt.items.length > 0) {
      return { rawText, pageCount: doc.numPages, structured: true, items: txt.items };
    }

    return { rawText, pageCount: doc.numPages, structured: false, items: [] };
  } finally {
    await doc.destroy();
  }
}
