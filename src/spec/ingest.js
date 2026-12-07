import path from 'node:path';
import { insertSpec } from '../db/repo.js';
import { emit } from '../orchestrator/events.js';
import { finalizeRequirements, normalizeSpec } from './normalize.js';
import { isGherkin, parseGherkin } from './parsers/gherkin.js';
import { parseMarkdown } from './parsers/markdown.js';
import { parseStructuredText } from './parsers/text.js';
import { isUserStories, parseUserStories } from './parsers/user-stories.js';

/**
 * Detect spec format from filename extension or text content.
 * @param {string} [filename]
 * @param {string} [rawText]
 */
export function detectSpecFormat(filename = '', rawText = '') {
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (ext === '.feature') return 'gherkin';
  if (ext === '.md' || ext === '.markdown') return 'md';
  if (ext === '.txt') return 'txt';

  const text = String(rawText || '').trim();
  if (!text) return 'none';
  if (isGherkin(text)) return 'gherkin';
  if (isUserStories(text)) return 'user_stories';
  return 'pasted';
}

function readFileRawText(file) {
  if (!file) return '';
  if (typeof file.rawText === 'string') return file.rawText;
  if (typeof file.content === 'string') return file.content;
  if (Buffer.isBuffer(file.buffer)) return file.buffer.toString('utf8');
  return '';
}

async function ingestSingleSource({ filename = null, rawText = '', format = null }, options = {}) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) {
    return { format: 'none', filename, rawText: '', requirements: [], usedLlm: false };
  }

  const detected = format || detectSpecFormat(filename || '', trimmed);
  let resolvedFormat = detected;
  let structuredItems = null;

  if (detected === 'gherkin') {
    structuredItems = parseGherkin(trimmed);
  } else if (detected === 'user_stories') {
    structuredItems = parseUserStories(trimmed);
  } else if (detected === 'md') {
    const md = parseMarkdown(trimmed);
    if (md.structured) structuredItems = md.items;
  } else {
    const txt = parseStructuredText(trimmed);
    if (txt.structured) {
      structuredItems = txt.items;
      if (detected === 'pasted' && (txt.format === 'gherkin' || txt.format === 'user_stories')) {
        resolvedFormat = txt.format;
      }
    }
  }

  const normalized = await normalizeSpec(
    { rawText: trimmed, items: structuredItems },
    options,
  );

  return {
    format: resolvedFormat,
    filename,
    rawText,
    requirements: normalized.requirements,
    usedLlm: normalized.usedLlm,
  };
}

/**
 * Ingest pasted text and/or uploaded spec files into normalized Requirement[].
 * Supports either a raw string, a single { filename, rawText } source, or { text, specText, files }.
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
  if (String(pasted || '').trim()) {
    sources.push({
      filename: input?.filename || null,
      rawText: String(pasted),
      format: input?.format || null,
    });
  }

  for (const file of input?.files || []) {
    const content = readFileRawText(file);
    if (!content.trim()) continue;
    sources.push({
      filename: file.originalname || file.filename || file.name || null,
      rawText: content,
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
  { db, config, mock } = {},
) {
  const result = await ingest(
    { specText, files },
    {
      runId,
      db,
      mock: mock ?? config?.llmMock,
    },
  );

  const savedSpecs = [];
  for (const spec of result.specs) {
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

  if (runId && db) {
    await emit(
      runId,
      {
        type: 'status',
        role: 'spec_normalizer',
        payload: {
          state: 'SPEC_INGESTED',
          mode: mode || result.mode,
          specCount: savedSpecs.length,
          requirementCount: result.requirements.length,
          formats: result.specs.map((s) => s.format),
          usedLlm: result.usedLlm,
        },
      },
      { db },
    );
  }

  return {
    ...result,
    savedSpecs,
  };
}
