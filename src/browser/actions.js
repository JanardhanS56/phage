import { z } from 'zod';
import { getRefEntry, resolveRef } from './snapshot.js';

export const LocatorSchema = z.object({
  by: z.enum(['role', 'label', 'text', 'placeholder', 'testid']),
  value: z.string().min(1),
  name: z.string().optional(),
  nth: z.number().int().min(0).optional(),
  exact: z.boolean().optional(),
});

const TargetRefRefine = (data) => Boolean(data.ref || data.target);
const TARGET_MSG = 'Either ref or target Locator is required';

export const ActionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('navigate'),
    url: z.string().min(1),
    intent: z.string().optional(),
  }),
  z
    .object({
      action: z.literal('click'),
      ref: z.string().min(1).optional(),
      target: LocatorSchema.optional(),
      intent: z.string().optional(),
    })
    .refine(TargetRefRefine, { message: TARGET_MSG }),
  z
    .object({
      action: z.literal('fill'),
      ref: z.string().min(1).optional(),
      target: LocatorSchema.optional(),
      value: z.string(),
      intent: z.string().optional(),
    })
    .refine(TargetRefRefine, { message: TARGET_MSG }),
  z
    .object({
      action: z.literal('select'),
      ref: z.string().min(1).optional(),
      target: LocatorSchema.optional(),
      value: z.string(),
      intent: z.string().optional(),
    })
    .refine(TargetRefRefine, { message: TARGET_MSG }),
  z
    .object({
      action: z.literal('check'),
      ref: z.string().min(1).optional(),
      target: LocatorSchema.optional(),
      checked: z.boolean().default(true),
      intent: z.string().optional(),
    })
    .refine(TargetRefRefine, { message: TARGET_MSG }),
  z.object({
    action: z.literal('press'),
    key: z.string().min(1),
    ref: z.string().min(1).optional(),
    target: LocatorSchema.optional(),
    intent: z.string().optional(),
  }),
  z
    .object({
      action: z.literal('hover'),
      ref: z.string().min(1).optional(),
      target: LocatorSchema.optional(),
      intent: z.string().optional(),
    })
    .refine(TargetRefRefine, { message: TARGET_MSG }),
  z.object({
    action: z.literal('scroll'),
    direction: z.enum(['up', 'down', 'top', 'bottom']),
    amount: z.number().int().positive().max(20_000).optional(),
    ref: z.string().min(1).optional(),
    target: LocatorSchema.optional(),
    intent: z.string().optional(),
  }),
  z
    .object({
      action: z.literal('wait'),
      ms: z.number().int().min(0).max(30_000).optional(),
      forText: z.string().min(1).optional(),
      timeoutMs: z.number().int().positive().max(30_000).optional(),
      intent: z.string().optional(),
    })
    .refine((d) => d.ms !== undefined || d.forText !== undefined, {
      message: 'wait requires ms or forText',
    }),
  z.object({
    action: z.literal('back'),
    intent: z.string().optional(),
  }),
  z.object({
    action: z.literal('assert'),
    kind: z.enum(['visible', 'not_visible', 'text', 'url', 'count']),
    ref: z.string().min(1).optional(),
    target: LocatorSchema.optional(),
    value: z.string().optional(),
    expected: z.union([z.string(), z.number()]).optional(),
    count: z.number().int().min(0).optional(),
    match: z.enum(['contains', 'equals']).default('contains'),
    timeoutMs: z.number().int().positive().max(30_000).optional(),
    intent: z.string().optional(),
  }),
  z.object({
    action: z.literal('ask_user'),
    kind: z.enum(['credentials', 'otp', 'info', 'confirm']),
    question: z.string().min(1),
    fields: z.array(z.string()).optional(),
    role: z.string().optional(),
  }),
  z.object({
    action: z.literal('note'),
    text: z.string().min(1),
  }),
  z.object({
    action: z.literal('finish'),
    status: z.enum(['pass', 'fail', 'blocked']),
    summary: z.string().min(1),
  }),
]);

/**
 * Convert a semantic Locator object into a Playwright Locator.
 */
export function resolveSemanticLocator(page, target) {
  let loc;
  switch (target.by) {
    case 'role':
      loc = page.getByRole(
        target.value,
        target.name !== undefined
          ? { name: target.name, exact: target.exact ?? true }
          : undefined,
      );
      break;
    case 'label':
      loc = page.getByLabel(target.value, { exact: target.exact ?? false });
      break;
    case 'text':
      loc = page.getByText(target.value, { exact: target.exact ?? false });
      break;
    case 'placeholder':
      loc = page.getByPlaceholder(target.value, { exact: target.exact ?? false });
      break;
    case 'testid':
      loc = page.getByTestId(target.value);
      break;
    default:
      throw new Error(`Unsupported locator strategy: ${target.by}`);
  }
  return target.nth !== undefined ? loc.nth(target.nth) : loc.first();
}

function resolveActionTarget(page, action, snapshot) {
  if (action.ref) {
    const entry = getRefEntry(page, action.ref, snapshot);
    const locator = resolveRef(page, action.ref, snapshot);
    return {
      locator,
      semanticLocator: entry?.locator || null,
      targetName: entry?.name || entry?.value || action.ref,
    };
  }
  if (action.target) {
    return {
      locator: resolveSemanticLocator(page, action.target),
      semanticLocator: action.target,
      targetName: action.target.name || action.target.value,
    };
  }
  return { locator: null, semanticLocator: null, targetName: '' };
}

function toPersistedStep(parsed, semanticLocator) {
  const step = { action: parsed.action };
  if (semanticLocator) step.target = semanticLocator;
  if ('url' in parsed && parsed.url) step.url = parsed.url;
  if ('value' in parsed && parsed.value !== undefined) step.value = parsed.value;
  if ('checked' in parsed) step.checked = parsed.checked;
  if ('key' in parsed) step.key = parsed.key;
  if ('direction' in parsed) step.direction = parsed.direction;
  if ('amount' in parsed && parsed.amount !== undefined) step.amount = parsed.amount;
  if ('ms' in parsed && parsed.ms !== undefined) step.ms = parsed.ms;
  if ('forText' in parsed && parsed.forText !== undefined) step.forText = parsed.forText;
  if ('kind' in parsed) step.kind = parsed.kind;
  if ('expected' in parsed && parsed.expected !== undefined) step.expected = parsed.expected;
  if ('count' in parsed && parsed.count !== undefined) step.count = parsed.count;
  if ('match' in parsed) step.match = parsed.match;
  if ('intent' in parsed && parsed.intent) step.intent = parsed.intent;
  return step;
}

async function runAssert(page, parsed, locator, timeout, sub) {
  const expectedVal = sub(String(parsed.expected ?? parsed.value ?? ''));
  switch (parsed.kind) {
    case 'visible':
      if (!locator) throw new Error('assert visible requires ref or target');
      await locator.waitFor({ state: 'visible', timeout });
      return;
    case 'not_visible':
      if (!locator) throw new Error('assert not_visible requires ref or target');
      await locator.waitFor({ state: 'hidden', timeout });
      return;
    case 'text': {
      const actual = locator
        ? await locator.innerText({ timeout })
        : await page.locator('body').innerText({ timeout });
      const normActual = String(actual || '').replace(/\s+/g, ' ').trim();
      const matched =
        parsed.match === 'equals'
          ? normActual === expectedVal
          : normActual.includes(expectedVal);
      if (!matched) {
        throw new Error(`Text assertion failed: expected ${parsed.match} "${expectedVal}", got "${normActual.slice(0, 200)}"`);
      }
      return;
    }
    case 'url': {
      const actualUrl = page.url();
      const matched =
        parsed.match === 'equals'
          ? actualUrl === expectedVal
          : actualUrl.includes(expectedVal);
      if (!matched) {
        throw new Error(`URL assertion failed: expected ${parsed.match} "${expectedVal}", got "${actualUrl}"`);
      }
      return;
    }
    case 'count': {
      if (!locator) throw new Error('assert count requires ref or target');
      const expectedCount = parsed.count ?? Number(parsed.expected);
      if (!Number.isFinite(expectedCount)) {
        throw new Error('assert count requires numeric count or expected');
      }
      const actualCount = await locator.count();
      if (actualCount !== expectedCount) {
        throw new Error(`Count assertion failed: expected ${expectedCount}, got ${actualCount}`);
      }
      return;
    }
    default:
      throw new Error(`Unsupported assert kind: ${parsed.kind}`);
  }
}

/**
 * Validate and execute a single Action protocol instruction against a Playwright Page.
 * Converts ref actions to semantic Locators for persistence and substitutes {{cred.*}} via vault.
 */
export async function executeAction(page, rawAction, vaultOrOptions = null, maybeOptions = {}) {
  const parsed = ActionSchema.parse(rawAction);

  const isOptionsOnly =
    vaultOrOptions &&
    typeof vaultOrOptions === 'object' &&
    typeof vaultOrOptions.substitute !== 'function';
  const vault = isOptionsOnly ? vaultOrOptions.vault || null : vaultOrOptions;
  const opts = isOptionsOnly ? vaultOrOptions : maybeOptions || {};
  const { guards = null, snapshot = null, timeoutMs = 5_000, allowDestructiveOverride = false } = opts;

  if (['ask_user', 'note', 'finish'].includes(parsed.action)) {
    return { ok: true, control: parsed.action, action: parsed, persistedStep: null };
  }

  const sub = (text) => (vault && typeof text === 'string' ? vault.substitute(text) : text);
  const { locator, semanticLocator, targetName } = resolveActionTarget(page, parsed, snapshot);

  if (guards) {
    const checkUrl = parsed.action === 'navigate' ? sub(parsed.url) : null;
    const destructiveCheckName = parsed.action === 'click' ? targetName : '';
    await guards.beforeAction({
      url: checkUrl,
      targetName: destructiveCheckName,
      allowDestructiveOverride,
    });
  }

  switch (parsed.action) {
    case 'navigate': {
      const targetUrl = sub(parsed.url);
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: Math.max(timeoutMs, 15_000) });
      guards?.recordPageVisit(page.url());
      break;
    }
    case 'click':
      await locator.click({ timeout: timeoutMs });
      break;
    case 'fill':
      await locator.fill(sub(parsed.value), { timeout: timeoutMs });
      break;
    case 'select':
      await locator.selectOption(sub(parsed.value), { timeout: timeoutMs });
      break;
    case 'check':
      if (parsed.checked) await locator.check({ timeout: timeoutMs });
      else await locator.uncheck({ timeout: timeoutMs });
      break;
    case 'press':
      if (locator) await locator.press(parsed.key, { timeout: timeoutMs });
      else await page.keyboard.press(parsed.key);
      break;
    case 'hover':
      await locator.hover({ timeout: timeoutMs });
      break;
    case 'scroll': {
      if (locator) {
        await locator.scrollIntoViewIfNeeded({ timeout: timeoutMs });
      } else {
        const step = parsed.amount ?? 500;
        const dy =
          parsed.direction === 'down'
            ? step
            : parsed.direction === 'up'
              ? -step
              : parsed.direction === 'bottom'
                ? 50_000
                : -50_000;
        await page.mouse.wheel(0, dy);
      }
      break;
    }
    case 'wait':
      if (parsed.forText) {
        await page
          .getByText(sub(parsed.forText))
          .first()
          .waitFor({ state: 'visible', timeout: parsed.timeoutMs ?? timeoutMs });
      } else {
        await page.waitForTimeout(parsed.ms ?? 0);
      }
      break;
    case 'back':
      await page.goBack({ waitUntil: 'domcontentloaded', timeout: Math.max(timeoutMs, 15_000) });
      break;
    case 'assert':
      await runAssert(page, parsed, locator, parsed.timeoutMs ?? timeoutMs, sub);
      break;
    default:
      throw new Error(`Unhandled action: ${parsed.action}`);
  }

  return {
    ok: true,
    action: parsed.action,
    targetName,
    persistedStep: toPersistedStep(parsed, semanticLocator),
  };
}
