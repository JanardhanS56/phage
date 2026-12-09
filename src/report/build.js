import fs from 'node:fs/promises';
import path from 'node:path';
import { getConfig } from '../config.js';
import { getPool } from '../db/pool.js';
import { redact } from '../db/redact.js';
import {
  getRun,
  insertArtifact,
  listArtifacts,
  listFindings,
  listLlmCalls,
  listResultsForRun,
  listSitePages,
  listSpecs,
  listTestCases,
} from '../db/repo.js';
import { renderHtmlReport } from './templates/html.js';
import { renderMarkdownReport } from './templates/markdown.js';
import { dedupeFindings } from '../triage/triage.js';

const SEVERITY_RANK = { critical: 0, major: 1, minor: 2, info: 3 };
const DIAGNOSTIC_KINDS = new Set(['bad_test', 'flaky', 'env_issue']);
const DIAGNOSTIC_DETECTORS = new Set(['rate_limit', 'bot_block']);

/**
 * Partition deduplicated findings into owner-facing website bugs,
 * accessibility issues, and test/environment diagnostics.
 * @param {Array<any>} findings
 */
export function categorizeFindings(findings = []) {
  const bugs = [];
  const accessibility = [];
  const diagnostics = [];
  for (const f of findings || []) {
    const kind = String(f?.kind || '').toLowerCase();
    const detector = String(f?.detector || '').toLowerCase();
    if (DIAGNOSTIC_KINDS.has(kind) || DIAGNOSTIC_DETECTORS.has(detector)) {
      diagnostics.push(f);
    } else if (kind === 'passive' && detector === 'axe') {
      accessibility.push(f);
    } else {
      bugs.push(f);
    }
  }
  return { bugs, accessibility, diagnostics };
}

function computeCostStats(llmCalls = []) {
  const byRole = {};
  const byProvider = {};
  let cacheHits = 0;
  let promptTokens = 0;
  let completionTokens = 0;

  for (const c of llmCalls) {
    const pt = Number(c.prompt_tokens ?? c.promptTokens ?? 0);
    const ct = Number(c.completion_tokens ?? c.completionTokens ?? 0);
    promptTokens += pt;
    completionTokens += ct;
    if (c.cache_hit ?? c.cacheHit) cacheHits += 1;

    const role = c.role || 'unknown';
    if (!byRole[role]) byRole[role] = { calls: 0, tokens: 0 };
    byRole[role].calls += 1;
    byRole[role].tokens += pt + ct;

    const provider = c.provider || 'unknown';
    if (!byProvider[provider]) byProvider[provider] = { calls: 0, tokens: 0 };
    byProvider[provider].calls += 1;
    byProvider[provider].tokens += pt + ct;
  }

  return {
    totalCalls: llmCalls.length,
    cacheHits,
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    byRole,
    byProvider,
  };
}

function buildTestTable(testCases = [], results = []) {
  const latestByCase = new Map();
  for (const r of results) {
    const key = r.test_case_id || r.local_id;
    const prev = latestByCase.get(key);
    if (!prev || (r.attempt ?? 1) >= (prev.attempt ?? 1)) {
      latestByCase.set(key, r);
    }
  }

  return testCases.map((tc) => {
    const r = latestByCase.get(tc.id) || latestByCase.get(tc.local_id) || null;
    const shotId = r?.screenshot_artifact_id || null;
    return {
      id: tc.id,
      localId: tc.local_id || tc.id,
      requirementId: tc.requirement_id || tc.requirementId || null,
      title: tc.title,
      category: tc.category || null,
      priority: tc.priority || null,
      origin: tc.origin || 'planner',
      status: r?.status || 'skipped',
      durationMs: r?.duration_ms ?? null,
      heals: r?.heals ?? 0,
      failedStep: r?.failed_step ?? null,
      error: r?.error || null,
      evidence: r?.evidence || null,
      screenshotArtifactId: shotId,
      screenshotUrl: shotId ? `/api/artifacts/${shotId}` : null,
    };
  });
}

function buildRequirementCoverage(specs = [], tests = [], findings = []) {
  const reqs = specs.flatMap((s) => (Array.isArray(s.requirements) ? s.requirements : []));
  return reqs.map((req) => {
    const linkedTests = tests.filter((t) => t.requirementId === req.id);
    const linkedFindings = findings.filter((f) => f.requirementId === req.id);
    const passed = linkedTests.filter((t) => t.status === 'pass').length;
    const failed = linkedTests.filter((t) => t.status === 'fail' || t.status === 'error').length;
    const skipped = linkedTests.filter((t) => t.status === 'skipped').length;
    const status =
      linkedTests.length === 0
        ? 'uncovered'
        : failed > 0
          ? 'covered_fail'
          : 'covered_pass';
    return {
      id: req.id,
      text: req.text,
      source: req.source || 'spec',
      confidence: req.confidence ?? null,
      testCount: linkedTests.length,
      passed,
      failed,
      skipped,
      findingsCount: linkedFindings.length,
      status,
    };
  });
}

function dedupeScreenshots(artifacts = []) {
  const byPath = new Map();
  for (const a of artifacts) {
    if (a.kind !== 'screenshot') continue;
    const key = String(a.path || a.id || '').replace(/\\/g, '/');
    byPath.set(key, {
      id: a.id,
      path: a.path,
      bytes: a.bytes,
      url: `/api/artifacts/${a.id}`,
    });
  }
  return Array.from(byPath.values());
}

function dedupeReportArtifacts(artifacts = []) {
  const byKind = new Map();
  for (const a of artifacts) {
    if (!['report_json', 'report_md', 'report_html'].includes(a.kind)) continue;
    byKind.set(a.kind, {
      id: a.id,
      kind: a.kind,
      path: a.path,
      bytes: a.bytes,
      url: `/api/artifacts/${a.id}`,
    });
  }
  return Array.from(byKind.values());
}

/**
 * Assemble and redact the complete report payload for a run.
 */
export async function assembleReportData(runId, { db = getPool(), vault = null, run: preloadedRun = null } = {}) {
  const [run, specs, testCases, results, rawFindings, llmCalls, artifacts, pages] = await Promise.all([
    preloadedRun ? Promise.resolve(preloadedRun) : getRun(runId, db),
    listSpecs(runId, db),
    listTestCases(runId, db),
    listResultsForRun(runId, db),
    listFindings(runId, db),
    listLlmCalls(runId, db),
    listArtifacts(runId, db),
    listSitePages(runId, db),
  ]);

  if (!run) {
    throw new Error(`Run not found: ${runId}`);
  }

  const vaultSecrets = vault?.listValues ? vault.listValues() : [];
  const normalizedRawFindings = rawFindings.map((f) => ({
    id: f.id,
    kind: f.kind,
    detector: f.detector || null,
    severity: f.severity || 'minor',
    title: f.title,
    explanation: f.explanation || null,
    requirementId: f.requirement_id || null,
    pageUrl: f.page_url || null,
    confidence: f.confidence ?? null,
    verdictModel: f.verdict_model || null,
    testResultId: f.test_result_id || null,
    humanLabel: f.human_label || null,
    humanNote: f.human_note || null,
    labeledAt: f.labeled_at || null,
  }));
  const findings = dedupeFindings(normalizedRawFindings).sort(
    (a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9),
  );

  const tests = buildTestTable(testCases, results);
  const requirementCoverage = buildRequirementCoverage(specs, tests, findings);
  const cost = computeCostStats(llmCalls);

  const screenshots = dedupeScreenshots(artifacts);
  const reportArtifacts = dedupeReportArtifacts(artifacts);

  const findingsBySeverity = { critical: 0, major: 0, minor: 0, info: 0 };
  const findingsByKind = { app_bug: 0, bad_test: 0, flaky: 0, env_issue: 0, passive: 0 };
  for (const f of findings) {
    if (f.severity in findingsBySeverity) findingsBySeverity[f.severity] += 1;
    if (f.kind in findingsByKind) findingsByKind[f.kind] += 1;
  }

  const groups = categorizeFindings(findings);

  const passed = tests.filter((t) => t.status === 'pass').length;
  const failed = tests.filter((t) => t.status === 'fail' || t.status === 'error').length;
  const skipped = tests.filter((t) => t.status === 'skipped').length;
  const heals = tests.reduce((sum, t) => sum + (t.heals || 0), 0);
  const pagesVisited = Math.max(pages.length, Number(run.summary?.pagesVisited ?? 0));

  const startedMs = run.started_at ? new Date(run.started_at).getTime() : null;
  const finishedMs = run.finished_at ? new Date(run.finished_at).getTime() : null;

  return redact(
    {
      generatedAt: new Date().toISOString(),
      run: {
        id: run.id,
        url: run.url,
        mode: run.mode,
        status: run.status,
        replayOf: run.replay_of || null,
        createdAt: run.created_at || null,
        startedAt: run.started_at || null,
        finishedAt: run.finished_at || null,
        durationMs: startedMs && finishedMs ? Math.max(0, finishedMs - startedMs) : run.summary?.durationMs ?? null,
      },
      summary: {
        pagesVisited,
        testsTotal: tests.length,
        passed,
        failed,
        skipped,
        heals,
        findingsTotal: findings.length,
        bugsCount: groups.bugs.length,
        accessibilityCount: groups.accessibility.length,
        diagnosticsCount: groups.diagnostics.length,
        findingsBySeverity,
        findingsByKind,
      },
      findings,
      requirementCoverage,
      tests,
      screenshots,
      reportArtifacts,
      cost,
    },
    vaultSecrets,
  );
}

/**
 * Generate report.json, report.md, and report.html, persist them to artifactsDir,
 * and register each file in the `artifacts` table.
 */
export async function buildReports(runId, { db = getPool(), config = getConfig(), artifactsDir, vault = null } = {}) {
  const report = await assembleReportData(runId, { db, vault });
  const baseDir = artifactsDir || config.artifactsDir;
  const runDir = path.resolve(baseDir, String(runId));
  await fs.mkdir(runDir, { recursive: true });

  const jsonStr = JSON.stringify(report, null, 2);
  const mdStr = renderMarkdownReport(report);
  const htmlStr = renderHtmlReport(report);

  const outputs = [
    { kind: 'report_json', filename: 'report.json', content: jsonStr },
    { kind: 'report_md', filename: 'report.md', content: mdStr },
    { kind: 'report_html', filename: 'report.html', content: htmlStr },
  ];

  const savedArtifacts = [];
  for (const out of outputs) {
    const fullPath = path.join(runDir, out.filename);
    await fs.writeFile(fullPath, out.content, 'utf8');
    const stat = await fs.stat(fullPath);
    const relPath = path.join(String(runId), out.filename);
    const row = await insertArtifact(
      { runId, kind: out.kind, path: relPath, bytes: stat.size },
      db,
    );
    savedArtifacts.push({
      id: row?.id || null,
      kind: out.kind,
      path: relPath,
      fullPath,
      bytes: stat.size,
      url: row?.id ? `/api/artifacts/${row.id}` : null,
    });
  }

  report.reportArtifacts = savedArtifacts;
  return { report, artifacts: savedArtifacts, markdown: mdStr, html: htmlStr };
}
