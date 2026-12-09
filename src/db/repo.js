import { getPool } from './pool.js';
import { redact } from './redact.js';

const redactText = (v) => (v === undefined || v === null ? null : redact(String(v)));
const toJson = (v) => (v === undefined || v === null ? null : JSON.stringify(redact(v)));
const firstRow = (res) => res.rows[0] || null;

const RUN_PATCH_COLUMNS = {
  status: ['status', (v) => v],
  mode: ['mode', (v) => v],
  config: ['config', (v) => JSON.stringify(redact(v ?? {}))],
  summary: ['summary', (v) => toJson(v)],
  startedAt: ['started_at', (v) => v],
  finishedAt: ['finished_at', (v) => v],
};

export async function createProject(
  { name, baseUrl, notes = null, plantedBugs = null },
  db = getPool(),
) {
  const res = await db.query(
    `INSERT INTO projects (name, base_url, notes, planted_bugs)
     VALUES ($1, $2, $3, $4::jsonb)
     RETURNING *`,
    [redactText(name), redactText(baseUrl), redactText(notes), toJson(plantedBugs)],
  );
  return firstRow(res);
}

export async function getProject(id, db = getPool()) {
  const res = await db.query('SELECT * FROM projects WHERE id = $1', [id]);
  return firstRow(res);
}

export async function createExperiment(
  { name, hypothesis = null, notes = null },
  db = getPool(),
) {
  const res = await db.query(
    `INSERT INTO experiments (name, hypothesis, notes)
     VALUES ($1, $2, $3)
     ON CONFLICT (name) DO UPDATE SET
       hypothesis = COALESCE(EXCLUDED.hypothesis, experiments.hypothesis),
       notes = COALESCE(EXCLUDED.notes, experiments.notes)
     RETURNING *`,
    [redactText(name), redactText(hypothesis), redactText(notes)],
  );
  return firstRow(res);
}

export async function createRun(
  {
    projectId = null,
    experimentId = null,
    url,
    mode = 'full',
    authorizationConfirmed = false,
    consentTraining = false,
    allowDestructive = false,
    agentVersion = null,
    config = {},
    replayOf = null,
  },
  db = getPool(),
) {
  const res = await db.query(
    `INSERT INTO runs (
       project_id, experiment_id, url, mode, authorization_confirmed,
       consent_training, allow_destructive, agent_version, config, replay_of
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)
     RETURNING *`,
    [
      projectId,
      experimentId,
      redactText(url),
      mode,
      Boolean(authorizationConfirmed),
      Boolean(consentTraining),
      Boolean(allowDestructive),
      redactText(agentVersion),
      JSON.stringify(redact(config ?? {})),
      replayOf,
    ],
  );
  return firstRow(res);
}

export async function updateRun(id, patch = {}, db = getPool()) {
  const sets = [];
  const params = [];

  for (const [key, value] of Object.entries(patch)) {
    const spec = RUN_PATCH_COLUMNS[key];
    if (!spec || value === undefined) continue;
    const [column, transform] = spec;
    params.push(transform(value));
    const cast = column === 'config' || column === 'summary' ? '::jsonb' : '';
    sets.push(`${column} = $${params.length}${cast}`);
  }

  if (sets.length === 0) return getRun(id, db);
  params.push(id);

  const res = await db.query(
    `UPDATE runs SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`,
    params,
  );
  return firstRow(res);
}

export async function getRun(id, db = getPool()) {
  const res = await db.query('SELECT * FROM runs WHERE id = $1', [id]);
  return firstRow(res);
}

export async function listRuns(
  { limit = 50, offset = 0, projectId = null, status = null } = {},
  db = getPool(),
) {
  const clauses = [];
  const params = [];

  if (projectId) {
    params.push(projectId);
    clauses.push(`project_id = $${params.length}`);
  }
  if (status) {
    params.push(status);
    clauses.push(`status = $${params.length}`);
  }

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  params.push(limit, offset);

  const res = await db.query(
    `SELECT * FROM runs ${where} ORDER BY created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );
  return res.rows;
}

export async function insertSpec(
  { runId, format, filename = null, rawText = null, requirements = [] },
  db = getPool(),
) {
  const res = await db.query(
    `INSERT INTO specs (run_id, format, filename, raw_text, requirements)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     RETURNING *`,
    [
      runId,
      format,
      redactText(filename),
      redactText(rawText),
      JSON.stringify(redact(requirements ?? [])),
    ],
  );
  return firstRow(res);
}

export async function upsertSitePage(
  {
    runId,
    url,
    title = null,
    depth = 0,
    requiresAuth = false,
    ariaSnapshot = null,
    forms = null,
    controls = null,
    links = null,
  },
  db = getPool(),
) {
  const res = await db.query(
    `INSERT INTO site_pages (run_id, url, title, depth, requires_auth, aria_snapshot, forms, controls, links)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb)
     ON CONFLICT (run_id, url) DO UPDATE SET
       title = EXCLUDED.title,
       depth = EXCLUDED.depth,
       requires_auth = EXCLUDED.requires_auth,
       aria_snapshot = EXCLUDED.aria_snapshot,
       forms = EXCLUDED.forms,
       controls = COALESCE(EXCLUDED.controls, site_pages.controls),
       links = COALESCE(EXCLUDED.links, site_pages.links)
     RETURNING *`,
    [
      runId,
      redactText(url),
      redactText(title),
      depth,
      Boolean(requiresAuth),
      redactText(ariaSnapshot),
      toJson(forms),
      toJson(controls),
      toJson(links),
    ],
  );
  return firstRow(res);
}

export async function insertTestCase(
  {
    runId,
    localId,
    requirementId = null,
    title,
    category = null,
    priority = null,
    preconditions = null,
    steps,
    origin,
    model = null,
    promptVersion = null,
  },
  db = getPool(),
) {
  const res = await db.query(
    `INSERT INTO test_cases (
       run_id, local_id, requirement_id, title, category, priority,
       preconditions, steps, origin, model, prompt_version
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11)
     RETURNING *`,
    [
      runId,
      localId,
      requirementId,
      redactText(title),
      category,
      priority,
      toJson(preconditions),
      JSON.stringify(redact(steps ?? [])),
      origin,
      model,
      promptVersion,
    ],
  );
  return firstRow(res);
}

export async function listTestCases(runId, db = getPool()) {
  const res = await db.query(
    'SELECT * FROM test_cases WHERE run_id = $1 ORDER BY created_at ASC, local_id ASC',
    [runId],
  );
  return res.rows;
}

export async function updateTestCaseSteps(id, steps, db = getPool()) {
  const res = await db.query(
    'UPDATE test_cases SET steps = $1::jsonb WHERE id = $2 RETURNING *',
    [JSON.stringify(redact(steps ?? [])), id],
  );
  return firstRow(res);
}

export async function insertArtifact(
  { runId, kind, storage = 'local', path, bytes = null },
  db = getPool(),
) {
  const res = await db.query(
    `INSERT INTO artifacts (run_id, kind, storage, path, bytes)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING *`,
    [runId, kind, storage, redactText(path), bytes],
  );
  return firstRow(res);
}

export async function insertResult(
  {
    testCaseId,
    attempt = 1,
    status,
    durationMs = null,
    failedStep = null,
    error = null,
    heals = 0,
    evidence = null,
    screenshotArtifactId = null,
  },
  db = getPool(),
) {
  const res = await db.query(
    `INSERT INTO test_results (
       test_case_id, attempt, status, duration_ms, failed_step,
       error, heals, evidence, screenshot_artifact_id
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
     RETURNING *`,
    [
      testCaseId,
      attempt,
      status,
      durationMs,
      failedStep,
      redactText(error),
      heals,
      toJson(evidence),
      screenshotArtifactId,
    ],
  );
  return firstRow(res);
}

export async function insertFinding(
  {
    runId,
    testResultId = null,
    kind,
    detector = null,
    severity = 'minor',
    title,
    explanation = null,
    requirementId = null,
    pageUrl = null,
    confidence = null,
    verdictModel = null,
    matchedBugId = null,
  },
  db = getPool(),
) {
  const res = await db.query(
    `INSERT INTO findings (
       run_id, test_result_id, kind, detector, severity, title,
       explanation, requirement_id, page_url, confidence, verdict_model, matched_bug_id
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     RETURNING *`,
    [
      runId,
      testResultId,
      kind,
      detector,
      severity,
      redactText(title),
      redactText(explanation),
      requirementId,
      redactText(pageUrl),
      confidence,
      verdictModel,
      matchedBugId,
    ],
  );
  return firstRow(res);
}

export async function labelFinding(
  id,
  { humanLabel, humanNote = null },
  db = getPool(),
) {
  const res = await db.query(
    `UPDATE findings
     SET human_label = $1, human_note = $2, labeled_at = NOW()
     WHERE id = $3
     RETURNING *`,
    [humanLabel, redactText(humanNote), id],
  );
  return firstRow(res);
}

export async function updateFindingMatch(id, matchedBugId, db = getPool()) {
  const res = await db.query(
    'UPDATE findings SET matched_bug_id = $1 WHERE id = $2 RETURNING *',
    [matchedBugId, id],
  );
  return firstRow(res);
}

export async function insertEvent(
  { runId, seq, type, role = null, payload = {} },
  db = getPool(),
) {
  const res = await db.query(
    `INSERT INTO agent_events (run_id, seq, type, role, payload)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     RETURNING *`,
    [runId, seq, type, role, JSON.stringify(redact(payload ?? {}))],
  );
  return firstRow(res);
}

export async function listEvents(runId, { sinceSeq = 0 } = {}, db = getPool()) {
  const res = await db.query(
    `SELECT * FROM agent_events
     WHERE run_id = $1 AND seq > $2
     ORDER BY seq ASC`,
    [runId, sinceSeq],
  );
  return res.rows;
}

export async function listRecentEvents(runId, limit = 30, db = getPool()) {
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 30));
  const res = await db.query(
    `SELECT * FROM agent_events
     WHERE run_id = $1
     ORDER BY seq DESC
     LIMIT $2`,
    [runId, safeLimit],
  );
  return (res.rows || []).slice().sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
}

export async function insertLlmCall(
  {
    runId = null,
    role,
    tier = null,
    provider = null,
    model = null,
    keyAlias = null,
    promptTokens = null,
    completionTokens = null,
    latencyMs = null,
    cacheHit = false,
    ok = true,
    error = null,
    promptVersion = null,
    skills = null,
    request = null,
    response = null,
  },
  db = getPool(),
) {
  const res = await db.query(
    `INSERT INTO llm_calls (
       run_id, role, tier, provider, model, key_alias,
       prompt_tokens, completion_tokens, latency_ms, cache_hit, ok,
       error, prompt_version, skills, request, response
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15::jsonb, $16::jsonb)
     RETURNING *`,
    [
      runId,
      role,
      tier,
      provider,
      model,
      keyAlias,
      promptTokens,
      completionTokens,
      latencyMs,
      Boolean(cacheHit),
      Boolean(ok),
      redactText(error),
      promptVersion,
      toJson(skills),
      toJson(request),
      toJson(response),
    ],
  );
  return firstRow(res);
}

export async function getLlmCache(hash, db = getPool()) {
  const res = await db.query(
    `UPDATE llm_cache SET hits = hits + 1 WHERE hash = $1 RETURNING *`,
    [hash],
  );
  return firstRow(res);
}

export async function setLlmCache(hash, response, db = getPool()) {
  const res = await db.query(
    `INSERT INTO llm_cache (hash, response)
     VALUES ($1, $2::jsonb)
     ON CONFLICT (hash) DO UPDATE SET response = EXCLUDED.response
     RETURNING *`,
    [hash, JSON.stringify(redact(response))],
  );
  return firstRow(res);
}

export async function getArtifact(id, db = getPool()) {
  const res = await db.query('SELECT * FROM artifacts WHERE id = $1', [id]);
  return firstRow(res);
}

export async function listArtifacts(runId, db = getPool()) {
  const res = await db.query(
    'SELECT * FROM artifacts WHERE run_id = $1 ORDER BY created_at ASC',
    [runId],
  );
  return res.rows;
}

export async function listSpecs(runId, db = getPool()) {
  const res = await db.query('SELECT * FROM specs WHERE run_id = $1', [runId]);
  return res.rows;
}

export async function getFinding(id, db = getPool()) {
  const res = await db.query('SELECT * FROM findings WHERE id = $1', [id]);
  return firstRow(res);
}

export async function listFindings(runId, db = getPool()) {
  const res = await db.query(
    'SELECT * FROM findings WHERE run_id = $1 ORDER BY created_at ASC',
    [runId],
  );
  return res.rows;
}

export async function listResultsForRun(runId, db = getPool()) {
  const res = await db.query(
    `SELECT tr.*, tc.local_id, tc.requirement_id, tc.title AS test_title, tc.category, tc.priority
     FROM test_results tr
     JOIN test_cases tc ON tc.id = tr.test_case_id
     WHERE tc.run_id = $1
     ORDER BY tr.created_at ASC, tr.attempt ASC`,
    [runId],
  );
  return res.rows;
}

export async function listLlmCalls(runId, db = getPool()) {
  const res = await db.query(
    'SELECT * FROM llm_calls WHERE run_id = $1 ORDER BY created_at ASC',
    [runId],
  );
  return res.rows;
}

export async function listSitePages(runId, db = getPool()) {
  const res = await db.query(
    'SELECT * FROM site_pages WHERE run_id = $1 ORDER BY depth ASC, url ASC',
    [runId],
  );
  return res.rows;
}

export async function getMaxEventSeq(runId, db = getPool()) {
  const res = await db.query(
    'SELECT COALESCE(MAX(seq), 0)::int AS max_seq FROM agent_events WHERE run_id = $1',
    [runId],
  );
  return res.rows[0]?.max_seq ?? 0;
}

export async function getRunStats(runId, db = getPool()) {
  const res = await db.query(
    `SELECT
       (SELECT COUNT(*)::int FROM agent_events WHERE run_id = $1) AS events,
       (SELECT COUNT(*)::int FROM findings WHERE run_id = $1) AS findings,
       (SELECT COUNT(*)::int FROM test_cases WHERE run_id = $1) AS test_cases,
       (SELECT COUNT(*)::int FROM llm_calls WHERE run_id = $1) AS llm_calls,
       (SELECT COALESCE(SUM(COALESCE(prompt_tokens, 0) + COALESCE(completion_tokens, 0)), 0)::int
        FROM llm_calls WHERE run_id = $1) AS tokens`,
    [runId],
  );
  return (
    res.rows[0] || {
      events: 0,
      findings: 0,
      test_cases: 0,
      llm_calls: 0,
      tokens: 0,
    }
  );
}

export async function markStaleRunsInterrupted(db = getPool()) {
  const res = await db.query(
    `UPDATE runs
     SET status = 'failed',
         finished_at = COALESCE(finished_at, NOW()),
         summary = COALESCE(summary, '{}'::jsonb) || '{"error":"interrupted by server restart"}'::jsonb
     WHERE status IN ('running', 'waiting_user')
     RETURNING id`,
  );
  return res.rows;
}
