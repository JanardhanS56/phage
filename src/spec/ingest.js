import path from 'node:path';
import { insertSpec } from '../db/repo.js';
import { emit } from '../orchestrator/events.js';
import { finalizeRequirements, normalizeSpec } from './normalize.js';
import { parseDocx } from './parsers/docx.js';
import { isGherkin, parseGherkin } from './parsers/gherkin.js';
import { parseImageMockup } from './parsers/image.js';
import { parseMarkdown } from './parsers/markdown.js';
import { parseOpenApiOrStructured } from './parsers/openapi.js';
import { parsePdf } from './parsers/pdf.js';
import { parseCsv, parseXlsx } from './parsers/spreadsheet.js';
import { parseStructuredText } from './parsers/text.js';
import { isUserStories, parseUserStories } from './parsers/user-stories.js';

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const BINARY_FORMATS = new Set(['pdf', 'docx', 'xlsx', 'image']);

/**
 * Detect spec format from filename extension, MIME type, or text content.
 * @param {string} [filename]
 * @param {string} [rawText]
 * @param {string} [mimetype]
 */
export function detectSpecFormat(filename = '', rawText = '', mimetype = '') {
  const ext = path.extname(String(filename || '')).toLowerCase();
  const mime = String(mimetype || '').toLowerCase();

  if (ext === '.feature') return 'gherkin';
  if (ext === '.md' || ext === '.markdown') return 'md';
  if (ext === '.txt') return 'txt';
  if (ext === '.pdf' || mime === 'application/pdf') return 'pdf';
  if (
    ext === '.docx' ||
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ) {
    return 'docx';
  }
  if (ext === '.yaml' || ext === '.yml') return 'yaml';
  if (ext === '.json') return 'json';
  if (ext === '.csv' || mime === 'text/csv') return 'csv';
  if (
    ext === '.xlsx' ||
    mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  ) {
    return 'xlsx';
  }
  if (IMAGE_EXTS.has(ext) || mime.startsWith('image/')) return 'image';

  const text = String(rawText || '').trim();
  if (!text) return 'none';
  if (isGherkin(text)) return 'gherkin';
  if (isUserStories(text)) return 'user_stories';
  return 'pasted';
}

function resolveFileBuffer(file) {
  if (!file) return null;
  if (Buffer.isBuffer(file.buffer)) return file.buffer;
  if (file.buffer instanceof Uint8Array) return Buffer.from(file.buffer);
  if (typeof file.base64 === 'string' && file.base64.length > 0) {
    return Buffer.from(file.base64, 'base64');
  }
  return null;
}

function readFileRawText(file, format) {
  if (!file) return '';
  if (typeof file.rawText === 'string') return file.rawText;
  if (typeof file.content === 'string') return file.content;
  if (!BINARY_FORMATS.has(format) && Buffer.isBuffer(file.buffer)) {
    return file.buffer.toString('utf8');
  }
  return '';
}

async function ingestSingleSource(
  { filename = null, rawText = '', buffer = null, mimetype = null, format = null },
  options = {},
) {
  const detected = format || detectSpecFormat(filename || '', rawText, mimetype || '');

  if (detected === 'image') {
    const imgRes = await parseImageMockup({ filename, buffer, mimetype }, options);
    return {
      format: imgRes.format,
      filename,
      rawText: imgRes.rawText,
      requirements: imgRes.requirements,
      usedLlm: imgRes.usedLlm,
    };
  }

  let effectiveRawText = String(rawText || '');
  let structuredItems = null;
  let resolvedFormat = detected;

  if (detected === 'pdf') {
    const pdf = await parsePdf(buffer);
    effectiveRawText = pdf.rawText;
    if (!effectiveRawText.trim()) {
      return { format: 'pdf', filename, rawText: '', requirements: [], usedLlm: false };
    }
    if (pdf.structured) structuredItems = pdf.items;
  } else if (detected === 'docx') {
    const docx = await parseDocx(buffer);
    effectiveRawText = docx.rawText;
    if (!effectiveRawText.trim()) {
      return { format: 'docx', filename, rawText: '', requirements: [], usedLlm: false };
    }
    if (docx.structured) structuredItems = docx.items;
  } else if (detected === 'xlsx') {
    const xlsx = await parseXlsx(buffer);
    effectiveRawText = xlsx.rawText;
    if (!effectiveRawText.trim()) {
      return { format: 'xlsx', filename, rawText: '', requirements: [], usedLlm: false };
    }
    if (xlsx.structured) structuredItems = xlsx.items;
  } else {
    const trimmed = effectiveRawText.trim();
    if (!trimmed) {
      return { format: 'none', filename, rawText: '', requirements: [], usedLlm: false };
    }

    if (detected === 'gherkin') {
      structuredItems = parseGherkin(trimmed);
    } else if (detected === 'user_stories') {
      structuredItems = parseUserStories(trimmed);
    } else if (detected === 'md') {
      const md = parseMarkdown(trimmed);
      if (md.structured) structuredItems = md.items;
    } else if (detected === 'json' || detected === 'yaml' || detected === 'openapi') {
      const ext = path.extname(String(filename || '')).toLowerCase() || (detected === 'json' ? '.json' : '.yaml');
      const parsed = parseOpenApiOrStructured(trimmed, { ext });
      resolvedFormat = parsed.format;
      if (parsed.structured) structuredItems = parsed.items;
    } else if (detected === 'csv') {
      const csv = parseCsv(trimmed);
      if (csv.structured) structuredItems = csv.items;
    } else {
      const txt = parseStructuredText(trimmed);
      if (txt.structured) {
        structuredItems = txt.items;
        if (detected === 'pasted' && (txt.format === 'gherkin' || txt.format === 'user_stories')) {
          resolvedFormat = txt.format;
        }
      }
    }
  }

  const normalized = await normalizeSpec(
    { rawText: effectiveRawText.trim(), items: structuredItems },
    options,
  );

  return {
    format: resolvedFormat,
    filename,
    rawText: effectiveRawText,
    requirements: normalized.requirements,
    usedLlm: normalized.usedLlm,
  };
}

/**
 * Ingest pasted text and/or uploaded spec files into normalized Requirement[].
 * Supports either a raw string, a single { filename, rawText, buffer } source, or { text, specText, files }.
 * When no spec is provided, returns mode="exploratory_nospec" with empty requirements.
 */
export async function ingest(input, options = {}) {
  if (typeof input === 'string') {
    const single = await ingestSingleSource({ rawText: input }, options);
    return {
      mode: single.format === 'none' ? 'exploratory_nospec' : 'full',
      format: single.format,
      rawText: single.rawText,
      requirements: single.requirements,
      usedLlm: single.usedLlm,
    };
  }

  const sources = [];
  const pasted = input?.specText ?? input?.text ?? input?.rawText ?? '';
  const singleBuffer = resolveFileBuffer(input);
  if (String(pasted || '').trim() || (singleBuffer && singleBuffer.length > 0)) {
    sources.push({
      filename: input?.filename || null,
      rawText: String(pasted || ''),
      buffer: singleBuffer,
      mimetype: input?.mimetype || null,
      format: input?.format || null,
    });
  }

  for (const file of input?.files || []) {
    const filename = file.originalname || file.filename || file.name || null;
    const mimetype = file.mimetype || null;
    const buffer = resolveFileBuffer(file);
    const detected = file.format || detectSpecFormat(filename || '', '', mimetype || '');
    const content = readFileRawText(file, detected);
    const hasContent = Boolean(content.trim()) || (buffer !== null && buffer.length > 0);
    if (!hasContent) continue;

    sources.push({
      filename,
      rawText: content,
      buffer,
      mimetype,
      format: file.format || null,
    });
  }

  if (sources.length === 0) {
    return {
      mode: 'exploratory_nospec',
      format: 'none',
      rawText: '',
      specs: [],
      requirements: [],
      usedLlm: false,
    };
  }

  const specs = [];
  let nextId = 1;
  let usedLlm = false;

  for (const src of sources) {
    const parsed = await ingestSingleSource(src, { ...options, startIndex: nextId });
    nextId += parsed.requirements.length;
    if (parsed.usedLlm) usedLlm = true;
    specs.push(parsed);
  }

  const combined = finalizeRequirements(
    specs.flatMap((s) => s.requirements),
    { startIndex: 1 },
  );

  return {
    mode: 'full',
    format: specs.length === 1 ? specs[0].format : 'multi',
    rawText: specs.map((s) => s.rawText).join('\n\n'),
    specs,
    requirements: combined,
    usedLlm,
  };
}

/**
 * Ingest specs for a created run, persist each spec row to `specs`, and emit a status event.
 */
export async function ingestAndSaveSpecs(
  { runId, mode, specText = '', files = [] },
  { db, config, mock, clientFactory, keyPool, llmConfig } = {},
) {
  const result = await ingest(
    { specText, files },
    {
      runId,
      db,
      mock: mock ?? config?.llmMock,
      clientFactory,
      keyPool,
      llmConfig,
    },
  );

  const nonEmptySpecs = result.specs.filter(
    (spec) => Array.isArray(spec.requirements) && spec.requirements.length > 0,
  );
  const savedSpecs = [];
  for (const spec of nonEmptySpecs) {
    const row = await insertSpec(
      {
        runId,
        format: spec.format,
        filename: spec.filename,
        rawText: spec.rawText,
        requirements: spec.requirements,
      },
      db,
    );
    savedSpecs.push(row);
  }

  const effectiveMode = result.requirements.length === 0 ? 'exploratory_nospec' : mode || result.mode;

  if (runId && db) {
    await emit(
      runId,
      {
        type: 'status',
        role: 'spec_normalizer',
        payload: {
          state: 'SPEC_INGESTED',
          mode: effectiveMode,
          specCount: savedSpecs.length,
          requirementCount: result.requirements.length,
          formats: nonEmptySpecs.map((s) => s.format),
          usedLlm: result.usedLlm,
        },
      },
      { db },
    );
  }

  return {
    ...result,
    mode: effectiveMode,
    savedSpecs,
  };
}
