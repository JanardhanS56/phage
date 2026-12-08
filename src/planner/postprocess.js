function stepSignature(step) {
  const target = step.target
    ? `${step.target.by}:${step.target.value}:${step.target.name || ''}:${step.target.nth ?? ''}`
    : '';
  return [
    step.action,
    step.url || '',
    target,
    step.value ?? '',
    step.checked ?? '',
    step.key || '',
    step.direction || '',
    step.kind || '',
    step.expected ?? '',
    step.count ?? '',
    step.match || '',
    step.forText || '',
    step.ms ?? '',
  ].join('|');
}

function testSignature(tc) {
  const role = tc.preconditions?.role || '';
  const stepsSig = (tc.steps || []).map(stepSignature).join('>');
  return `${role}::${stepsSig}`;
}

function titleKey(tc) {
  return `${tc.category}::${String(tc.title || '').trim().toLowerCase().replace(/\s+/g, ' ')}`;
}

function normalizeMatchText(value) {
  return String(value || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function buildUrlExpectedForPage(pageUrl) {
  try {
    const parsed = new URL(String(pageUrl || ''));
    return parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : parsed.hostname;
  } catch {
    return String(pageUrl || '').trim() || '/';
  }
}

function resolveTargetPagesForStep(steps, stepIdx, pages) {
  const navStep = [...steps.slice(0, stepIdx)].reverse().find((s) => s.action === 'navigate' && s.url);
  if (!navStep?.url) return pages;

  const navRaw = String(navStep.url).trim();
  const matched = pages.filter((p) => {
    const pageUrl = String(p?.url || '').trim();
    if (!pageUrl) return false;
    if (pageUrl === navRaw) return true;
    try {
      const pu = new URL(pageUrl);
      if (navRaw.startsWith('/')) return pu.pathname === navRaw;
      const nu = new URL(navRaw);
      return pu.origin === nu.origin && pu.pathname === nu.pathname;
    } catch {
      return false;
    }
  });
  return matched.length > 0 ? matched : pages;
}

function isNonVisiblePageTitleAssertion(step, candidatePages = []) {
  if (!step || step.action !== 'assert' || step.kind !== 'text' || step.target) {
    return null;
  }
  const expectedNorm = normalizeMatchText(step.expected ?? step.value);
  if (!expectedNorm) return null;

  for (const page of candidatePages) {
    const titleNorm = normalizeMatchText(page?.title);
    if (!titleNorm) continue;
    const matchesTitle =
      expectedNorm === titleNorm ||
      (expectedNorm.length >= 12 && titleNorm.includes(expectedNorm)) ||
      (titleNorm.length >= 12 && expectedNorm.includes(titleNorm));
    if (!matchesTitle) continue;

    const visibleSources = [
      page?.ariaSnapshot || '',
      ...(Array.isArray(page?.controls)
        ? page.controls.map((c) => `${c?.name || ''} ${c?.text || ''} ${c?.label || ''}`)
        : []),
    ];
    const visibleNorm = normalizeMatchText(visibleSources.join(' '));
    // Only rewrite/drop if the target page's visible ARIA/controls text does not contain the expected string.
    if (!visibleNorm.includes(expectedNorm)) {
      return page;
    }
  }
  return null;
}

/**
 * Prevent false `bad_test` failures when a planner emits `assert{kind:"text"}`
 * targeting an HTML `<title>` string that is absent from visible body text.
 * Drops redundant title assertions or converts sole title assertions to `assert{kind:"url"}`.
 * @param {Array<any>} tests
 * @param {{ pages?: Array<any> }} [siteMap]
 */
export function sanitizeTitleTextAssertions(tests = [], siteMap = {}) {
  const pages = Array.isArray(siteMap?.pages) ? siteMap.pages : [];
  if (pages.length === 0) {
    return { tests: [...tests], rewrittenCount: 0 };
  }

  let rewrittenCount = 0;
  const sanitized = tests.map((tc) => {
    const steps = Array.isArray(tc?.steps) ? tc.steps : [];
    const badIndexes = new Set();
    const matchedPages = new Map();

    steps.forEach((step, idx) => {
      const candidatePages = resolveTargetPagesForStep(steps, idx, pages);
      const matchedPage = isNonVisiblePageTitleAssertion(step, candidatePages);
      if (matchedPage) {
        badIndexes.add(idx);
        matchedPages.set(idx, matchedPage);
      }
    });

    if (badIndexes.size === 0) return tc;

    const remainingAsserts = steps.filter((s, idx) => s.action === 'assert' && !badIndexes.has(idx));
    const nextSteps = [];
    for (let i = 0; i < steps.length; i += 1) {
      if (!badIndexes.has(i)) {
        nextSteps.push(steps[i]);
        continue;
      }
      rewrittenCount += 1;
      // Keep at least one assertion in the test by converting the first bad title assertion to a URL check.
      if (remainingAsserts.length === 0 && !nextSteps.some((s) => s.action === 'assert')) {
        const navStep = [...steps.slice(0, i)].reverse().find((s) => s.action === 'navigate' && s.url);
        const page = matchedPages.get(i);
        const expectedUrl = buildUrlExpectedForPage(navStep?.url || page?.url);
        nextSteps.push({
          action: 'assert',
          kind: 'url',
          expected: expectedUrl,
          match: 'contains',
          intent: steps[i].intent || `Verify page URL contains ${expectedUrl}`,
        });
      }
    }

    return { ...tc, steps: nextSteps };
  });

  return { tests: sanitized, rewrittenCount };
}

/**
 * Remove duplicate tests that share identical step sequences or category+title.
 * @param {Array<any>} tests
 */
export function dedupeTests(tests = []) {
  const seenSteps = new Set();
  const seenTitles = new Set();
  const kept = [];
  const dropped = [];

  for (const tc of tests) {
    const sKey = testSignature(tc);
    const tKey = titleKey(tc);
    if (seenSteps.has(sKey) || seenTitles.has(tKey)) {
      dropped.push({
        id: tc.id,
        requirementId: tc.requirementId ?? null,
        title: tc.title,
        reason: seenSteps.has(sKey) ? 'Duplicate test step sequence' : 'Duplicate test title and category',
      });
      continue;
    }
    seenSteps.add(sKey);
    seenTitles.add(tKey);
    kept.push(tc);
  }

  return { tests: kept, dropped };
}

const PRIORITY_RANK = { high: 0, medium: 1, low: 2 };

/**
 * Cap test suite to maxTests while preserving at least one test per covered
 * requirement before filling remaining slots by priority.
 * @param {Array<any>} tests
 * @param {number} [maxTests]
 */
export function capTestsByLimit(tests = [], maxTests = 25) {
  const limit = Number.isFinite(Number(maxTests)) && Number(maxTests) > 0 ? Math.floor(Number(maxTests)) : 25;
  if (tests.length <= limit) {
    return { tests: [...tests], dropped: [] };
  }

  const indexed = tests.map((tc, index) => ({ tc, index }));
  indexed.sort((a, b) => {
    const pa = PRIORITY_RANK[a.tc.priority] ?? 1;
    const pb = PRIORITY_RANK[b.tc.priority] ?? 1;
    return pa !== pb ? pa - pb : a.index - b.index;
  });

  const selected = new Set();
  const coveredReqs = new Set();

  for (const item of indexed) {
    if (selected.size >= limit) break;
    const reqId = item.tc.requirementId;
    if (reqId && !coveredReqs.has(reqId)) {
      coveredReqs.add(reqId);
      selected.add(item.index);
    }
  }

  for (const item of indexed) {
    if (selected.size >= limit) break;
    selected.add(item.index);
  }

  const kept = [];
  const dropped = [];
  for (let i = 0; i < tests.length; i += 1) {
    if (selected.has(i)) {
      kept.push(tests[i]);
    } else {
      dropped.push({
        id: tests[i].id,
        requirementId: tests[i].requirementId ?? null,
        title: tests[i].title,
        reason: `Exceeded max_tests cap (${limit})`,
      });
    }
  }

  return { tests: kept, dropped };
}

/**
 * Guarantee every kept test has a unique localId (T1..Tn fallback on collisions).
 * @param {Array<any>} tests
 */
export function ensureUniqueLocalIds(tests = []) {
  const used = new Set();
  let seq = 1;
  return tests.map((tc) => {
    let candidate = String(tc.id || '').trim();
    if (!candidate || used.has(candidate)) {
      while (used.has(`T${seq}`)) seq += 1;
      candidate = `T${seq}`;
      seq += 1;
    }
    used.add(candidate);
    return { ...tc, id: candidate };
  });
}

/**
 * Ensure every requirement has at least one kept test or an explicit recorded skip reason.
 */
export function reconcileRequirementCoverage(requirements = [], tests = [], skipped = [], dropped = []) {
  const covered = new Set(tests.map((t) => t.requirementId).filter(Boolean));
  const skipMap = new Map();
  for (const s of skipped || []) {
    if (s?.requirementId && !skipMap.has(s.requirementId)) {
      skipMap.set(s.requirementId, s.reason);
    }
  }

  const uncovered = [];
  for (const req of requirements || []) {
    if (!req?.id || covered.has(req.id)) continue;
    if (!skipMap.has(req.id)) {
      const relatedDrop = dropped.find((d) => d.requirementId === req.id);
      const reason = relatedDrop
        ? `Generated test(s) for ${req.id} dropped: ${relatedDrop.reason}`
        : `No valid test case produced for ${req.id}`;
      skipMap.set(req.id, reason);
    }
    uncovered.push({ requirementId: req.id, reason: skipMap.get(req.id) });
  }

  return {
    skipped: Array.from(skipMap.entries()).map(([requirementId, reason]) => ({ requirementId, reason })),
    uncovered,
  };
}
