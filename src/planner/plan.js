import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { getConfig } from '../config.js';
import { redact } from '../db/redact.js';
import { insertSpec, insertTestCase } from '../db/repo.js';
import { complete } from '../llm/router.js';
import { logger } from '../logger.js';
import { emit } from '../orchestrator/events.js';
import { finalizeRequirements } from '../spec/normalize.js';
import {
  capTestsByLimit,
  dedupeTests,
  ensureUniqueLocalIds,
  reconcileRequirementCoverage,
  sanitizeTitleTextAssertions,
} from './postprocess.js';
import { PlannerRawResponseSchema, validateTestSuite } from './schema.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROMPT_PATH = path.resolve(__dirname, '../../prompts/planner.md');

const InferredRequirementsSchema = z.object({
  requirements: z.array(
    z.object({
      text: z.string().min(1),
      section: z.string().optional(),
      confidence: z.number().min(0).max(1).optional(),
    }),
  ),
});

const INFER_PROMPT = [
  'Infer up to 12 concise, distinct, testable browser QA requirements from this website site map.',
  'Reply with ONE JSON object: {"requirements":[{"text":"...","section":"...","confidence":0.6}]}.',
  'Cover navigation links, visible headings, buttons/interactive controls, and forms/inputs observed in pages[].controls, pages[].ariaSnapshot, pages[].links, and forms[].',
  'Only state behaviours directly supported by observed controls and visible content; never write requirements asserting HTML <title> metadata strings.',
].join(' ');

let cachedPrompt = null;

function loadPlannerPrompt() {
  if (cachedPrompt) return cachedPrompt;
  const raw = fs.readFileSync(PROMPT_PATH, 'utf8');
  const lines = raw.split(/\r?\n/);
  const verMatch = lines[0]?.match(/^version:\s*(.+)$/i);
  const version = verMatch ? verMatch[1].trim() : '1';
  const body = (verMatch ? lines.slice(1) : lines).join('\n').trim();
  cachedPrompt = { version, body };
  return cachedPrompt;
}

function canPersist({ runId, db }) {
  if (!runId) return false;
  if (db) return true;
  const cfg = getConfig();
  return Boolean(String(process.env.TEST_DATABASE_URL || cfg.databaseUrl || '').trim());
}

export function compactSiteMapForPlanner(siteMap = {}) {
  const rawPages = Array.isArray(siteMap?.pages) ? siteMap.pages : [];
  const pages = rawPages.slice(0, 40).map((p) => {
    const out = {
      url: p.url,
      title: p.title || '',
      requiresAuth: Boolean(p.requiresAuth),
    };
    const hasControls = Array.isArray(p.controls) && p.controls.length > 0;
    if (p.ariaSnapshot) out.ariaSnapshot = String(p.ariaSnapshot).slice(0, hasControls ? 400 : 800);
    if (hasControls) out.controls = p.controls.slice(0, 25);
    if (Array.isArray(p.links) && p.links.length > 0) out.links = p.links.slice(0, 10);
    return out;
  });

  const forms = Array.isArray(siteMap?.forms) ? siteMap.forms.slice(0, 30) : [];
  const authWalls = Array.isArray(siteMap?.authWalls) ? siteMap.authWalls : [];
  return redact({
    pageCount: siteMap?.pageCount ?? pages.length,
    pages,
    forms,
    authWalls,
    llmSummary: siteMap?.llmSummary || null,
  });
}

export function buildPlannerSkillContext({ requirements = [], siteMap = {}, roles = [] } = {}) {
  const pages = Array.isArray(siteMap?.pages) ? siteMap.pages : [];
  const forms = Array.isArray(siteMap?.forms) ? siteMap.forms : [];
  const authWalls = Array.isArray(siteMap?.authWalls) ? siteMap.authWalls : [];
  const fields = forms.flatMap((f) => f.fields || []);

  const hasPasswordField = fields.some(
    (f) => f.type === 'password' || /password/i.test(`${f.name || ''} ${f.label || ''}`),
  );
  const hasLogin =
    roles.length > 0 ||
    authWalls.length > 0 ||
    hasPasswordField ||
    pages.some((p) => p.requiresAuth || /\/(login|signin|sign-in|auth)\b/i.test(String(p.url || '')));
  const hasRulesOrValidation = fields.some(
    (f) => f.required || ['email', 'number', 'url', 'tel'].includes(String(f.type || '').toLowerCase()),
  );

  const text = [
    siteMap?.llmSummary?.summary,
    ...(siteMap?.llmSummary?.keyFlows || []),
    ...pages.map((p) => `${p.url || ''} ${p.title || ''} ${p.ariaSnapshot || ''}`),
  ]
    .filter(Boolean)
    .join(' ');

  return {
    url: pages[0]?.url || '',
    hasForm: forms.length > 0,
    inputCount: fields.length,
    forms,
    hasPasswordField,
    hasLogin,
    hasRulesOrValidation,
    requirements,
    text,
  };
}

async function inferRequirementsFromSiteMap({ runId, compactSite, db, persist, emitEvent, llmOptions }) {
  const res = await complete({
    runId,
    role: 'spec_normalizer',
    system: INFER_PROMPT,
    user: JSON.stringify(compactSite),
    schema: InferredRequirementsSchema,
    db,
    ...(llmOptions || {}),
  });

  const rawItems = (res.data?.requirements || []).map((item) => ({
    ...item,
    confidence: Math.min(0.7, Number(item?.confidence ?? 0.6)),
  }));

  let inferred = finalizeRequirements(rawItems, {
    startIndex: 1,
    defaultSource: 'inferred',
    defaultConfidence: 0.6,
  });

  if (inferred.length === 0 && compactSite.pages?.length > 0) {
    inferred = finalizeRequirements(
      compactSite.pages.slice(0, 5).map((p) => ({
        text: `Page at ${p.url} loads cleanly and renders its primary visible controls.`,
        section: 'Exploratory',
        confidence: 0.5,
      })),
      { startIndex: 1, defaultSource: 'inferred', defaultConfidence: 0.5 },
    );
  }

  if (persist) {
    await insertSpec({ runId, format: 'none', rawText: null, requirements: inferred }, db);
    await emitEvent('status', {
      state: 'REQUIREMENTS_INFERRED',
      mode: 'exploratory_nospec',
      count: inferred.length,
      requirements: inferred.map((r) => r.id),
    });
  }

  return inferred;
}

/**
 * Generate, validate, deduplicate, cap, and persist a browser test suite.
 */
export async function generatePlan(params = {}) {
  const {
    runId = null,
    requirements = [],
    siteMap = {},
    roles = [],
    mode = 'full',
    maxTests = params.max_tests ?? 25,
    useSkills = true,
    db,
    llmOptions = {},
  } = params;

  const persist = canPersist({ runId, db });
  const emitEvent = async (type, payload) => {
    if (!persist) return null;
    return emit(runId, { type, role: 'planner', payload }, db ? { db } : undefined);
  };

  const compactSite = compactSiteMapForPlanner(siteMap);
  let effectiveRequirements = Array.isArray(requirements) ? requirements : [];
  let inferredRequirements = [];

  if (effectiveRequirements.length === 0) {
    inferredRequirements = await inferRequirementsFromSiteMap({
      runId,
      compactSite,
      db,
      persist,
      emitEvent,
      llmOptions,
    });
    effectiveRequirements = inferredRequirements;
  }

  const effectiveMode = inferredRequirements.length > 0 ? 'exploratory_nospec' : mode;
  await emitEvent('intent', {
    message: `Planning browser tests for ${effectiveRequirements.length} requirement(s) across ${compactSite.pages.length} page(s)`,
    requirementCount: effectiveRequirements.length,
    pageCount: compactSite.pages.length,
    mode: effectiveMode,
  });

  const prompt = loadPlannerPrompt();
  const skillContext = buildPlannerSkillContext({
    requirements: effectiveRequirements,
    siteMap: compactSite,
    roles,
  });

  const llmRes = await complete({
    runId,
    role: 'planner',
    system: prompt.body,
    promptVersion: prompt.version,
    user: JSON.stringify(
      redact({
        requirements: effectiveRequirements,
        siteMap: compactSite,
        roles,
        maxTests,
      }),
    ),
    schema: PlannerRawResponseSchema,
    skills: useSkills ? skillContext : [],
    db,
    ...llmOptions,
  });

  const validated = validateTestSuite(llmRes.data);
  const titleSanitized = sanitizeTitleTextAssertions(validated.tests, compactSite);
  if (titleSanitized.rewrittenCount > 0) {
    logger.info('Sanitized non-visible <title> text assertions in planner output', {
      runId,
      rewrittenCount: titleSanitized.rewrittenCount,
    });
  }
  const deduped = dedupeTests(titleSanitized.tests);
  const capped = capTestsByLimit(deduped.tests, maxTests);
  const finalTests = ensureUniqueLocalIds(capped.tests);
  const dropped = [...validated.dropped, ...deduped.dropped, ...capped.dropped];
  const coverage = reconcileRequirementCoverage(
    effectiveRequirements,
    finalTests,
    validated.skipped,
    dropped,
  );

  for (const d of dropped) {
    logger.warn('Planner dropped test case', { runId, testId: d.id, title: d.title, reason: d.reason });
    await emitEvent('warning', {
      kind: 'dropped_test',
      testId: d.id,
      title: d.title,
      reason: d.reason,
    });
  }

  const savedTestCases = [];
  if (persist) {
    for (const tc of finalTests) {
      const preconditions = tc.destructive ? { ...tc.preconditions, destructive: true } : tc.preconditions;
      const row = await insertTestCase(
        {
          runId,
          localId: tc.id,
          requirementId: tc.requirementId ?? null,
          title: tc.title,
          category: tc.category,
          priority: tc.priority,
          preconditions,
          steps: tc.steps,
          origin: 'planner',
          model: llmRes.model || null,
          promptVersion: prompt.version,
        },
        db,
      );
      savedTestCases.push(row);
    }

    await emitEvent('status', {
      state: 'PLAN_READY',
      mode: effectiveMode,
      testCount: finalTests.length,
      droppedCount: dropped.length,
      skippedCount: coverage.skipped.length,
      model: llmRes.model || null,
      promptVersion: prompt.version,
    });
  }

  return {
    tests: finalTests,
    dropped,
    skipped: coverage.skipped,
    uncovered: coverage.uncovered,
    requirements: effectiveRequirements,
    inferredRequirements,
    savedTestCases,
    model: llmRes.model || null,
    provider: llmRes.provider || null,
    promptVersion: prompt.version,
    cached: Boolean(llmRes.cached),
  };
}
