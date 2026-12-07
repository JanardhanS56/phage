function tokenize(text) {
  return new Set(
    String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 3),
  );
}

/**
 * Match detected findings against benchmark plantedBugs or knownIssues.
 */
export function matchFindingsToIssues(findings = [], issues = []) {
  const matches = [];
  const matchedBugIds = new Set();

  for (const finding of findings || []) {
    const fId = finding.id || null;
    if (finding.matched_bug_id || finding.matchedBugId) {
      const bugId = finding.matched_bug_id || finding.matchedBugId;
      matchedBugIds.add(bugId);
      matches.push({ findingId: fId, bugId, reason: 'existing matched_bug_id' });
      continue;
    }

    const fText = `${finding.title || ''} ${finding.explanation || ''} ${finding.detector || ''}`.toLowerCase();
    const fTokens = tokenize(fText);
    const fReq = finding.requirement_id || finding.requirementId || null;

    let best = null;
    for (const issue of issues || []) {
      if (!issue?.id) continue;
      if (issue.detectableBlackBox === 'no') continue;

      let score = 0;
      const reasons = [];
      if (issue.detector && finding.detector && issue.detector === finding.detector) {
        score += 3;
        reasons.push(`detector=${issue.detector}`);
      }
      if (issue.requirementId && fReq && issue.requirementId === fReq) {
        score += 2;
        reasons.push(`req=${fReq}`);
      }
      if (Array.isArray(issue.keywords)) {
        const kwHits = issue.keywords.filter((kw) => fText.includes(String(kw).toLowerCase()));
        if (kwHits.length > 0) {
          score += kwHits.length;
          reasons.push(`keywords=${kwHits.join(',')}`);
        }
      }
      const descTokens = tokenize(`${issue.description || ''} ${issue.how || ''}`);
      let overlap = 0;
      for (const t of descTokens) {
        if (fTokens.has(t)) overlap += 1;
      }
      if (overlap >= 2) {
        score += overlap * 0.5;
        reasons.push(`overlap=${overlap}`);
      }

      if (score >= 2 && (!best || score > best.score)) {
        best = { bugId: issue.id, score, reason: reasons.join(';') };
      }
    }

    if (best) {
      matchedBugIds.add(best.bugId);
      matches.push({ findingId: fId, bugId: best.bugId, reason: best.reason });
    }
  }

  return { matches, matchedBugIds: Array.from(matchedBugIds) };
}

/**
 * Compute all BASEPLAN section 12 evaluation metrics for a single run.
 */
export function computeRunMetrics(runData = {}) {
  const {
    run = {},
    specs = [],
    sitePages = [],
    testCases = [],
    results = [],
    findings = [],
    llmCalls = [],
    events = [],
    benchmark = {},
  } = runData;

  const totalTests = testCases.length;
  const badTestResultIds = new Set(
    findings
      .filter((f) => f.kind === 'bad_test' || f.human_label === 'bad_test' || f.humanLabel === 'bad_test')
      .map((f) => f.test_result_id || f.testResultId)
      .filter(Boolean),
  );
  const badTestReqIds = new Set(
    findings
      .filter((f) => f.kind === 'bad_test' || f.human_label === 'bad_test' || f.humanLabel === 'bad_test')
      .map((f) => f.requirement_id || f.requirementId)
      .filter(Boolean),
  );

  const latestByTc = new Map();
  for (const r of results) {
    const key = r.test_case_id || r.local_id;
    const prev = latestByTc.get(key);
    if (!prev || (r.attempt ?? 1) >= (prev.attempt ?? 1)) {
      latestByTc.set(key, r);
    }
  }

  let validTests = 0;
  let totalHeals = 0;
  const coveredReqIds = new Set();

  for (const tc of testCases) {
    const r = latestByTc.get(tc.id) || latestByTc.get(tc.local_id);
    totalHeals += Number(r?.heals || 0);
    const reqId = tc.requirement_id || tc.requirementId;
    if (reqId) coveredReqIds.add(reqId);

    const isInfraError = r?.status === 'error';
    const isBadTest =
      (r?.id && badTestResultIds.has(r.id)) ||
      (r?.status === 'fail' && reqId && badTestReqIds.has(reqId));
    if (!isInfraError && !isBadTest && r?.status !== 'skipped') {
      validTests += 1;
    }
  }

  const validTestRate = totalTests > 0 ? Number((validTests / totalTests).toFixed(4)) : 0;
  const healsPerTest = totalTests > 0 ? Number((totalHeals / totalTests).toFixed(4)) : 0;

  const issues = [
    ...(Array.isArray(benchmark.plantedBugs) ? benchmark.plantedBugs : []),
    ...(Array.isArray(benchmark.knownIssues) ? benchmark.knownIssues : []),
  ];
  const detectableIssues = issues.filter((i) => i.detectableBlackBox !== 'no');
  const nonBlackBoxIssues = issues.filter((i) => i.detectableBlackBox === 'no');
  const matchRes = matchFindingsToIssues(findings, issues);
  const bugDetectionRate =
    detectableIssues.length > 0
      ? Number((matchRes.matchedBugIds.length / detectableIssues.length).toFixed(4))
      : null;

  const labelled = findings.filter((f) => f.human_label || f.humanLabel);
  const trueBugs = labelled.filter((f) => (f.human_label || f.humanLabel) === 'true_bug').length;
  const falsePositives = labelled.filter((f) => (f.human_label || f.humanLabel) === 'false_positive').length;
  const findingPrecision = labelled.length > 0 ? Number((trueBugs / labelled.length).toFixed(4)) : null;
  const falsePositiveRate = labelled.length > 0 ? Number((falsePositives / labelled.length).toFixed(4)) : null;

  const flakyFindings = findings.filter((f) => f.kind === 'flaky').length;
  const flakyRate = totalTests > 0 ? Number((flakyFindings / totalTests).toFixed(4)) : 0;

  const requirements = specs.flatMap((s) => (Array.isArray(s.requirements) ? s.requirements : []));
  const requirementCoverage =
    requirements.length > 0
      ? Number((coveredReqIds.size / requirements.length).toFixed(4))
      : null;

  const pagesVisited = Math.max(sitePages.length, Number(run.summary?.pagesVisited ?? 0));
  const formsDiscovered = sitePages.reduce(
    (sum, p) => sum + (Array.isArray(p.forms) ? p.forms.length : 0),
    0,
  );
  const knownPages = Number(benchmark.knownPages || 0);
  const knownForms = Number(benchmark.knownForms || 0);
  const pageCoverage = knownPages > 0 ? Number(Math.min(1, pagesVisited / knownPages).toFixed(4)) : null;
  const formCoverage = knownForms > 0 ? Number(Math.min(1, formsDiscovered / knownForms).toFixed(4)) : null;

  let tokens = 0;
  let cacheHits = 0;
  let plannerCalls = 0;
  let smartTokens = 0;
  let fastTokens = 0;

  for (const c of llmCalls) {
    const pt = Number(c.prompt_tokens ?? c.promptTokens ?? 0);
    const ct = Number(c.completion_tokens ?? c.completionTokens ?? 0);
    tokens += pt + ct;
    if (c.cache_hit ?? c.cacheHit) cacheHits += 1;
    if (c.role === 'planner') plannerCalls += 1;
    if (c.tier === 'fast') fastTokens += pt + ct;
    else smartTokens += pt + ct;
  }

  const cacheHitRate = llmCalls.length > 0 ? Number((cacheHits / llmCalls.length).toFixed(4)) : 0;
  const askUserCount = events.filter((e) => e.type === 'ask_user').length;
  const startedMs = run.started_at ? new Date(run.started_at).getTime() : null;
  const finishedMs = run.finished_at ? new Date(run.finished_at).getTime() : null;
  const wallTimeMs =
    startedMs !== null && finishedMs !== null
      ? Math.max(0, finishedMs - startedMs)
      : Number(run.summary?.durationMs ?? 0);
  const costUnits = Number((smartTokens + fastTokens * 0.25).toFixed(1));

  return {
    totalTests,
    validTests,
    validTestRate,
    detectableBugsTotal: detectableIssues.length,
    nonBlackBoxIssuesCount: nonBlackBoxIssues.length,
    matchedBugsCount: matchRes.matchedBugIds.length,
    matchedBugIds: matchRes.matchedBugIds,
    matches: matchRes.matches,
    bugDetectionRate,
    findingsTotal: findings.length,
    labelledFindingsCount: labelled.length,
    findingPrecision,
    falsePositiveRate,
    flakyCount: flakyFindings,
    flakyRate,
    requirementsTotal: requirements.length,
    requirementCoverage,
    pagesVisited,
    formsDiscovered,
    pageCoverage,
    formCoverage,
    llmCalls: llmCalls.length,
    plannerCalls,
    tokens,
    cacheHits,
    cacheHitRate,
    healsTotal: totalHeals,
    healsPerTest,
    askUserCount,
    wallTimeMs,
    costUnits,
  };
}

function avg(nums) {
  const valid = nums.filter((n) => typeof n === 'number' && Number.isFinite(n));
  if (valid.length === 0) return null;
  return Number((valid.reduce((a, b) => a + b, 0) / valid.length).toFixed(4));
}

/**
 * Aggregate metrics across N repeated benchmark runs.
 */
export function aggregateRunMetrics(metricList = []) {
  return {
    repeats: metricList.length,
    validTestRate: avg(metricList.map((m) => m.validTestRate)),
    bugDetectionRate: avg(metricList.map((m) => m.bugDetectionRate)),
    findingPrecision: avg(metricList.map((m) => m.findingPrecision)),
    falsePositiveRate: avg(metricList.map((m) => m.falsePositiveRate)),
    flakyRate: avg(metricList.map((m) => m.flakyRate)),
    requirementCoverage: avg(metricList.map((m) => m.requirementCoverage)),
    pagesVisited: avg(metricList.map((m) => m.pagesVisited)),
    formsDiscovered: avg(metricList.map((m) => m.formsDiscovered)),
    llmCalls: avg(metricList.map((m) => m.llmCalls)),
    plannerCalls: avg(metricList.map((m) => m.plannerCalls)),
    tokens: avg(metricList.map((m) => m.tokens)),
    cacheHitRate: avg(metricList.map((m) => m.cacheHitRate)),
    healsPerTest: avg(metricList.map((m) => m.healsPerTest)),
    askUserCount: avg(metricList.map((m) => m.askUserCount)),
    wallTimeMs: avg(metricList.map((m) => m.wallTimeMs)),
    costUnits: avg(metricList.map((m) => m.costUnits)),
  };
}
