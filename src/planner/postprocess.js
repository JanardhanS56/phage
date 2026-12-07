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
