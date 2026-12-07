import { z } from 'zod';
import { LocatorSchema } from '../browser/actions.js';

export { LocatorSchema };

export const PLANNER_CATEGORIES = ['functional', 'negative', 'edge', 'auth', 'a11y', 'navigation'];
export const PLANNER_PRIORITIES = ['high', 'medium', 'low'];

const IntentField = z.string().trim().min(1, 'intent is required');

const BaseStepSchemas = [
  z.object({
    action: z.literal('navigate'),
    url: z.string().trim().min(1),
    intent: IntentField,
  }),
  z.object({
    action: z.literal('click'),
    target: LocatorSchema,
    intent: IntentField,
  }),
  z.object({
    action: z.literal('fill'),
    target: LocatorSchema,
    value: z.string(),
    intent: IntentField,
  }),
  z.object({
    action: z.literal('select'),
    target: LocatorSchema,
    value: z.string(),
    intent: IntentField,
  }),
  z.object({
    action: z.literal('check'),
    target: LocatorSchema,
    checked: z.boolean().default(true),
    intent: IntentField,
  }),
  z.object({
    action: z.literal('press'),
    key: z.string().trim().min(1),
    target: LocatorSchema.optional(),
    intent: IntentField,
  }),
  z.object({
    action: z.literal('hover'),
    target: LocatorSchema,
    intent: IntentField,
  }),
  z.object({
    action: z.literal('scroll'),
    direction: z.enum(['up', 'down', 'top', 'bottom']),
    amount: z.number().int().positive().max(20_000).optional(),
    target: LocatorSchema.optional(),
    intent: IntentField,
  }),
  z.object({
    action: z.literal('wait'),
    ms: z.number().int().min(0).max(30_000).optional(),
    forText: z.string().trim().min(1).optional(),
    timeoutMs: z.number().int().positive().max(30_000).optional(),
    intent: IntentField,
  }),
  z.object({
    action: z.literal('back'),
    intent: IntentField,
  }),
  z.object({
    action: z.literal('assert'),
    kind: z.enum(['visible', 'not_visible', 'text', 'url', 'count']),
    target: LocatorSchema.optional(),
    value: z.string().optional(),
    expected: z.union([z.string(), z.number()]).optional(),
    count: z.number().int().min(0).optional(),
    match: z.enum(['contains', 'equals']).default('contains'),
    timeoutMs: z.number().int().positive().max(30_000).optional(),
    intent: IntentField,
  }),
];

export const StepSchema = z.discriminatedUnion('action', BaseStepSchemas).superRefine((step, ctx) => {
  if (step.action === 'wait' && step.ms === undefined && step.forText === undefined) {
    ctx.addIssue({ code: 'custom', message: 'wait requires ms or forText' });
  }
  if (step.action === 'assert') {
    if ((step.kind === 'visible' || step.kind === 'not_visible') && !step.target) {
      ctx.addIssue({ code: 'custom', message: `assert ${step.kind} requires target` });
    }
    if (step.kind === 'count') {
      const hasCount = step.count !== undefined || Number.isFinite(Number(step.expected ?? step.value));
      if (!step.target || !hasCount) {
        ctx.addIssue({ code: 'custom', message: 'assert count requires target and numeric count' });
      }
    }
    if ((step.kind === 'text' || step.kind === 'url') && step.expected === undefined && step.value === undefined) {
      ctx.addIssue({ code: 'custom', message: `assert ${step.kind} requires expected or value` });
    }
  }
});

export const TestCaseSchema = z
  .object({
    id: z.string().trim().min(1),
    requirementId: z.string().trim().min(1).nullable().optional(),
    title: z.string().trim().min(1),
    category: z.enum(PLANNER_CATEGORIES),
    priority: z.enum(PLANNER_PRIORITIES).default('medium'),
    preconditions: z
      .object({
        role: z.string().trim().min(1).optional(),
      })
      .default({}),
    destructive: z.boolean().optional().default(false),
    steps: z.array(StepSchema).min(1),
  })
  .superRefine((tc, ctx) => {
    if (!tc.steps.some((s) => s.action === 'assert')) {
      ctx.addIssue({ code: 'custom', path: ['steps'], message: 'Test must contain at least one assert step' });
    }
    const first = tc.steps[0];
    if (first?.action !== 'navigate' && !tc.preconditions?.role) {
      ctx.addIssue({
        code: 'custom',
        path: ['steps', 0],
        message: 'Test must start with navigate or declare preconditions.role',
      });
    }
  });

export const SkippedRequirementSchema = z.object({
  requirementId: z.string().trim().min(1),
  reason: z.string().trim().min(1),
});

export const TestSuiteSchema = z.object({
  tests: z.array(TestCaseSchema),
  skipped: z.array(SkippedRequirementSchema).default([]),
});

export const PlannerRawResponseSchema = z
  .object({
    tests: z.array(z.record(z.string(), z.unknown())).default([]),
    skipped: z.array(SkippedRequirementSchema).default([]),
  })
  .refine((d) => d.tests.length > 0 || d.skipped.length > 0, {
    message: 'Planner output must include tests or skipped requirements',
  });

function formatIssues(issues = []) {
  return issues
    .slice(0, 6)
    .map((i) => `${i.path?.length ? i.path.join('.') : 'test'}: ${i.message}`)
    .join('; ');
}

function normalizeStepInput(rawStep) {
  if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) return rawStep;
  const step = { ...rawStep };
  if (step.target && typeof step.target === 'object' && !Array.isArray(step.target) && Object.keys(step.target).length === 0) {
    delete step.target;
  }
  if (step.action === 'navigate' && !step.url && step.target?.value) {
    step.url = String(step.target.value);
    delete step.target;
  }
  if ((step.action === 'fill' || step.action === 'select') && step.value === undefined && step.expected !== undefined) {
    step.value = String(step.expected);
    delete step.expected;
  }
  if (step.action === 'assert' && step.expected === undefined && step.expect !== undefined) {
    step.expected = step.expect;
  }
  delete step.expect;
  return step;
}

function normalizeTestCaseInput(rawTc) {
  if (!rawTc || typeof rawTc !== 'object' || Array.isArray(rawTc)) return rawTc;
  const tc = { ...rawTc };
  if (!tc.id && tc.localId) tc.id = tc.localId;
  delete tc.localId;
  if (typeof tc.category === 'string') tc.category = tc.category.trim().toLowerCase();
  if (typeof tc.priority === 'string') tc.priority = tc.priority.trim().toLowerCase();
  if (Array.isArray(tc.steps)) tc.steps = tc.steps.map(normalizeStepInput);
  return tc;
}

/**
 * Validate a single candidate TestCase against the BASEPLAN section 4 schema.
 * @param {unknown} rawTc
 * @returns {{ ok: true, data: z.infer<typeof TestCaseSchema> } | { ok: false, error: string }}
 */
export function validateTestCase(rawTc) {
  if (!rawTc || typeof rawTc !== 'object' || Array.isArray(rawTc)) {
    return { ok: false, error: 'TestCase must be an object' };
  }
  if (Array.isArray(rawTc.steps)) {
    const refIdx = rawTc.steps.findIndex((s) => s && typeof s === 'object' && 'ref' in s && s.ref !== undefined);
    if (refIdx >= 0) {
      return { ok: false, error: `steps.${refIdx}: ref is not allowed in planned tests; use semantic target` };
    }
  }
  const normalized = normalizeTestCaseInput(rawTc);
  const parsed = TestCaseSchema.safeParse(normalized);
  if (!parsed.success) {
    return { ok: false, error: formatIssues(parsed.error.issues) };
  }
  return { ok: true, data: parsed.data };
}

/**
 * Validate a test suite ({ tests, skipped } or TestCase[]), separating valid tests
 * from invalid ones with per-test drop reasons.
 */
export function validateTestSuite(rawSuite) {
  const input = Array.isArray(rawSuite) ? { tests: rawSuite, skipped: [] } : rawSuite;
  if (!input || typeof input !== 'object') {
    return { ok: false, tests: [], dropped: [{ id: null, title: null, reason: 'Suite must be an object' }], skipped: [] };
  }

  const rawTests = Array.isArray(input.tests) ? input.tests : [];
  const valid = [];
  const dropped = [];

  for (let i = 0; i < rawTests.length; i += 1) {
    const raw = rawTests[i];
    const res = validateTestCase(raw);
    if (res.ok) {
      valid.push(res.data);
    } else {
      dropped.push({
        index: i,
        id: raw?.id || raw?.localId || `index-${i}`,
        requirementId: raw?.requirementId || null,
        title: raw?.title || null,
        reason: res.error,
      });
    }
  }

  const skippedParsed = z.array(SkippedRequirementSchema).safeParse(input.skipped ?? []);
  const skipped = skippedParsed.success ? skippedParsed.data : [];

  return {
    ok: dropped.length === 0 && skippedParsed.success,
    tests: valid,
    dropped,
    skipped,
  };
}
