import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getConfig } from '../config.js';
import { redact } from '../db/redact.js';
import { insertLlmCall } from '../db/repo.js';
import { logger } from '../logger.js';
import { emit } from '../orchestrator/events.js';
import { checkBudget, recordUsage } from './budget.js';
import { computeCacheKey, getCachedResponse, setCachedResponse } from './cache.js';
import { buildRepairPrompt, parseAndValidateJson } from './json.js';
import { getKeyPool, parseRetryAfterMs } from './keypool.js';
import {
  buildChatMessages,
  createProviderClient,
  extractMessageText,
  loadLlmConfig,
} from './providers.js';
import {
  formatSkillsForPrompt,
  loadSkills,
  selectSkills,
  summarizeSkills,
} from './skills.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MOCK_DIR = path.resolve(__dirname, '../../tests/fixtures/llm');
const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_OPEN_MS = 60_000;

/** @type {Map<string, { consecutiveFailures: number, openUntilMs: number, lastError: string | null }>} */
const circuitBreakers = new Map();

function isDbAvailable() {
  const cfg = getConfig();
  return Boolean(String(process.env.TEST_DATABASE_URL || cfg.databaseUrl || '').trim());
}

function getBreaker(provider) {
  let state = circuitBreakers.get(provider);
  if (!state) {
    state = { consecutiveFailures: 0, openUntilMs: 0, lastError: null };
    circuitBreakers.set(provider, state);
  }
  return state;
}

export function isCircuitOpen(provider, now = Date.now) {
  const state = getBreaker(provider);
  return now() < state.openUntilMs;
}

export function recordCircuitSuccess(provider) {
  const state = getBreaker(provider);
  state.consecutiveFailures = 0;
  state.openUntilMs = 0;
  state.lastError = null;
}

export function recordCircuitFailure(provider, errorMsg, now = Date.now) {
  const state = getBreaker(provider);
  state.consecutiveFailures += 1;
  state.lastError = errorMsg || 'provider error';
  if (state.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD) {
    state.openUntilMs = now() + CIRCUIT_OPEN_MS;
  }
}

export function getCircuitBreakerStatus(now = Date.now) {
  const currentMs = now();
  const out = {};
  for (const [provider, state] of circuitBreakers.entries()) {
    out[provider] = {
      consecutiveFailures: state.consecutiveFailures,
      open: currentMs < state.openUntilMs,
      openRemainingMs: Math.max(0, state.openUntilMs - currentMs),
      lastError: state.lastError,
    };
  }
  return out;
}

export function resetCircuitBreakers() {
  circuitBreakers.clear();
}

function resolveSkillsInput(skills, role) {
  if (!skills) return [];
  const all = loadSkills();
  if (Array.isArray(skills)) {
    return skills
      .map((item) => {
        if (typeof item === 'string') return all.find((s) => s.name === item) || null;
        return item && item.name ? item : null;
      })
      .filter(Boolean);
  }
  if (typeof skills === 'object') {
    return selectSkills({ role, ...skills }, all);
  }
  return [];
}

function loadMockFixture(role, mockDir = DEFAULT_MOCK_DIR) {
  const filePath = path.join(mockDir, `${role}.json`);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing LLM mock fixture for role "${role}": ${filePath}`);
  }
  return fs.readFileSync(filePath, 'utf8');
}

async function persistTelemetry({ db, runId, entry, eventPayload, extraSecrets }) {
  if (!db && !isDbAvailable()) return;
  const safeEntry = redact(entry, extraSecrets);
  const safeEvent = redact(eventPayload, extraSecrets);
  try {
    await insertLlmCall(safeEntry, db);
  } catch (err) {
    if (db) throw err;
    logger.warn('Failed to persist llm_calls row', { error: err?.message || String(err) });
  }
  if (runId) {
    try {
      await emit(
        runId,
        { type: 'llm_call', role: safeEntry.role, payload: safeEvent },
        { db },
      );
    } catch (err) {
      if (db) throw err;
      logger.warn('Failed to emit llm_call event', { error: err?.message || String(err) });
    }
  }
}

function maybeInjectFault(faultRate, random) {
  if (!faultRate || faultRate <= 0) return;
  if (random() >= faultRate) return;
  const is429 = random() < 0.5;
  const err = new Error(
    is429 ? 'Injected 429 rate limit fault' : 'Injected 503 upstream fault',
  );
  err.status = is429 ? 429 : 503;
  err.injectedFault = true;
  if (is429) err.headers = { 'retry-after': '1' };
  throw err;
}

async function invokeChat({
  client,
  model,
  messages,
  temperature,
  jsonMode,
  faultRate,
  random,
  signal,
}) {
  maybeInjectFault(faultRate, random);
  const params = { model, messages, temperature };
  if (jsonMode !== false) {
    params.response_format = { type: 'json_object' };
  }
  const reqOpts = signal ? { signal } : undefined;
  try {
    return await client.chat.completions.create(params, reqOpts);
  } catch (err) {
    // Some OpenAI-compatible endpoints (including Groq json_validate_failed) reject response_format on 400.
    if (
      params.response_format &&
      err?.status === 400 &&
      /response_format|(?:validate|generate) json|json_validate_failed/i.test(String(err?.message || ''))
    ) {
      delete params.response_format;
      return client.chat.completions.create(params, reqOpts);
    }
    throw err;
  }
}

function extractUsage(completion) {
  const usage = completion?.usage || {};
  return {
    promptTokens: Number(usage.prompt_tokens) || 0,
    completionTokens: Number(usage.completion_tokens) || 0,
  };
}

function createAbortError(message = 'Run cancelled') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function sleepWithAbort(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(createAbortError());
  return new Promise((resolve, reject) => {
    // Add 15ms buffer so OS timer jitter does not wake 1ms before cooldownUntilMs.
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms + 15);
    timer.unref?.();
    function onAbort() {
      clearTimeout(timer);
      reject(createAbortError());
    }
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function computeRateLimitState(pool, llmCfg, tiersToTry, errors) {
  const poolStatus = pool.getStatus ? pool.getStatus() : {};
  const providers = new Set(
    tiersToTry.flatMap((t) => (llmCfg.tiers?.[t] || []).map((c) => c.provider)),
  );
  let minCooldownMs = Infinity;
  let minRefillMs = Infinity;

  for (const provider of providers) {
    for (const entry of poolStatus[provider] || []) {
      if (entry.coolingDown) {
        minCooldownMs = Math.min(minCooldownMs, entry.cooldownRemainingMs || 0);
      } else if ((entry.tokens ?? 1) < 1) {
        const rpm = Math.max(1, Number(entry.rpm) || 20);
        minRefillMs = Math.min(minRefillMs, Math.ceil(60_000 / rpm));
      }
    }
  }

  const effectiveCooldownMs = Number.isFinite(minCooldownMs) ? minCooldownMs : minRefillMs;
  const allRateLimited =
    Number.isFinite(effectiveCooldownMs) ||
    (errors.length > 0 && errors.every((e) => e.includes('no key available') || e.includes('429')));

  return {
    allRateLimited,
    retryMs: Number.isFinite(effectiveCooldownMs) ? effectiveCooldownMs : 60_000,
    hasBoundedCooldown: Number.isFinite(effectiveCooldownMs),
  };
}

/**
 * Route an LLM call through cache, budget, mock fixtures, key pool,
 * provider fallback, JSON validation/repair, circuit breaker, and DB telemetry.
 */
export async function complete(options) {
  const {
    run = null,
    runId: explicitRunId = null,
    role,
    system = '',
    user,
    schema = null,
    skills = [],
    images = [],
    promptVersion = '1',
    temperature: explicitTemp,
    tier: explicitTier = null,
    forceTier = null,
    noSkills = false,
    jsonMode = true,
    skipCache = false,
    db,
    mock: explicitMock,
    mockDir = DEFAULT_MOCK_DIR,
    llmConfig: customLlmConfig,
    keyPool: customKeyPool,
    clientFactory = createProviderClient,
    faultRate: explicitFaultRate,
    random = Math.random,
    now = Date.now,
    budgetLimits,
    waitOnRateLimitMs = 0,
    signal = null,
    sleep = sleepWithAbort,
  } = options || {};

  if (!role) throw new TypeError('role is required');
  if (user === undefined || user === null) throw new TypeError('user prompt is required');

  const cfg = getConfig();
  const llmCfg = customLlmConfig || loadLlmConfig();
  const pool = customKeyPool || getKeyPool();
  const extraSecrets = pool.getAllKeyValues ? pool.getAllKeyValues() : [];
  const runId = run?.id ?? explicitRunId ?? null;
  const baseTier = forceTier || explicitTier || llmCfg.roles?.[role] || 'fast';
  const temperature = explicitTemp ?? llmCfg.temperature?.[role] ?? 0;
  const faultRate = explicitFaultRate ?? cfg.llmFaultRate ?? 0;

  const selectedSkills = noSkills ? [] : resolveSkillsInput(skills, role);
  const skillRefs = summarizeSkills(selectedSkills);
  const skillsBlock = formatSkillsForPrompt(selectedSkills);
  const effectiveSystem = [system, skillsBlock].filter(Boolean).join('\n\n');

  const cacheHash = computeCacheKey({
    role,
    promptVersion,
    system: effectiveSystem,
    user,
    skills: skillRefs,
    images,
  });

  if (!skipCache) {
    const cached = await getCachedResponse(cacheHash, { db });
    if (cached !== null) {
      const candidateData = cached && cached.data !== undefined ? cached.data : cached;
      const checked = parseAndValidateJson(candidateData, schema);
      if (checked.ok) {
        await persistTelemetry({
          db,
          runId,
          extraSecrets,
          entry: {
            runId,
            role,
            tier: baseTier,
            provider: cached?.provider || 'cache',
            model: cached?.model || 'cache',
            keyAlias: null,
            promptTokens: 0,
            completionTokens: 0,
            latencyMs: 0,
            cacheHit: true,
            ok: true,
            promptVersion,
            skills: skillRefs,
            request: { role, promptVersion, system: effectiveSystem, user },
            response: checked.data,
          },
          eventPayload: {
            role,
            tier: baseTier,
            provider: cached?.provider || 'cache',
            model: cached?.model || 'cache',
            cacheHit: true,
            ok: true,
            latencyMs: 0,
          },
        });
        return {
          data: checked.data,
          raw: null,
          cached: true,
          role,
          tier: baseTier,
          provider: cached?.provider || 'cache',
          model: cached?.model || 'cache',
          keyAlias: null,
          usage: { promptTokens: 0, completionTokens: 0 },
          latencyMs: 0,
        };
      }
    }
  }

  const useMock =
    explicitMock !== undefined ? Boolean(explicitMock) : cfg.llmMock && options.clientFactory === undefined;

  if (useMock) {
    checkBudget(runId, budgetLimits);
    const startMs = now();
    const rawMock = loadMockFixture(role, mockDir);
    const parsed = parseAndValidateJson(rawMock, schema);
    if (!parsed.ok) {
      throw new Error(`Invalid mock fixture for role "${role}": ${parsed.error}`);
    }
    const latencyMs = Math.max(0, now() - startMs);
    const usage = { promptTokens: 50, completionTokens: 50 };
    recordUsage(runId, usage);

    await persistTelemetry({
      db,
      runId,
      extraSecrets,
      entry: {
        runId,
        role,
        tier: baseTier,
        provider: 'mock',
        model: 'mock',
        keyAlias: 'mock#1',
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        latencyMs,
        cacheHit: false,
        ok: true,
        promptVersion,
        skills: skillRefs,
        request: { role, promptVersion, system: effectiveSystem, user },
        response: parsed.data,
      },
      eventPayload: {
        role,
        tier: baseTier,
        provider: 'mock',
        model: 'mock',
        keyAlias: 'mock#1',
        ...usage,
        latencyMs,
        cacheHit: false,
        ok: true,
        mock: true,
      },
    });

    return {
      data: parsed.data,
      raw: rawMock,
      cached: false,
      mock: true,
      role,
      tier: baseTier,
      provider: 'mock',
      model: 'mock',
      keyAlias: 'mock#1',
      usage,
      latencyMs,
    };
  }

  const canEscalate =
    llmCfg.escalation?.invalidJsonEscalatesTier !== false &&
    baseTier === 'fast' &&
    Array.isArray(llmCfg.tiers?.smart) &&
    llmCfg.tiers.smart.length > 0;

  const maxWaitMs = Math.max(0, Number(waitOnRateLimitMs) || 0);
  let waitedMs = 0;

  while (true) {
    if (signal?.aborted) throw createAbortError();

    const tiersToTry = [baseTier];
    const errors = [];
    let sawInvalidJson = false;

    for (let tIdx = 0; tIdx < tiersToTry.length; tIdx += 1) {
      const activeTier = tiersToTry[tIdx];
      const candidates = llmCfg.tiers?.[activeTier] || [];

      for (const candidate of candidates) {
        const { provider, model } = candidate;
        if (isCircuitOpen(provider, now)) {
          errors.push(`${provider}/${model}: circuit open`);
          continue;
        }

        const maxKeyAttempts = Math.max(1, pool.getKeyCount ? pool.getKeyCount(provider) : 1);
        for (let kAttempt = 0; kAttempt < maxKeyAttempts; kAttempt += 1) {
          if (signal?.aborted) throw createAbortError();
          const keyInfo = pool.acquireKey(provider);
          if (!keyInfo) {
            errors.push(`${provider}/${model}: no key available`);
            break;
          }

          checkBudget(runId, budgetLimits);
          const tierTimeoutMs = llmCfg.timeouts?.[activeTier] ?? (activeTier === 'vision' ? 60_000 : 25_000);
          const client = clientFactory(provider, keyInfo.key, { llmConfig: llmCfg, timeoutMs: tierTimeoutMs });
          const messages = buildChatMessages({ system: effectiveSystem, user, images });
          const startMs = now();

          try {
            const completion = await invokeChat({
              client,
              model,
              messages,
              temperature,
              jsonMode,
              faultRate,
              random,
              signal,
            });
            const latencyMs = Math.max(0, now() - startMs);
            recordCircuitSuccess(provider);
            const usage = extractUsage(completion);
            recordUsage(runId, usage);

            let rawText = extractMessageText(completion);
            let parsed = parseAndValidateJson(rawText, schema);

            if (!parsed.ok) {
              sawInvalidJson = true;
              // One repair retry with the validation/parse error message.
              checkBudget(runId, budgetLimits);
              const repairMessages = [
                ...messages,
                { role: 'assistant', content: rawText },
                { role: 'user', content: buildRepairPrompt({ raw: rawText, error: parsed.error }) },
              ];
              const repairStart = now();
              const repairCompletion = await invokeChat({
                client,
                model,
                messages: repairMessages,
                temperature: 0,
                jsonMode,
                faultRate,
                random,
                signal,
              });
              const repairUsage = extractUsage(repairCompletion);
              recordUsage(runId, repairUsage);
              usage.promptTokens += repairUsage.promptTokens;
              usage.completionTokens += repairUsage.completionTokens;

              rawText = extractMessageText(repairCompletion);
              parsed = parseAndValidateJson(rawText, schema);
              const totalLatency = latencyMs + Math.max(0, now() - repairStart);

              if (!parsed.ok) {
                errors.push(`${provider}/${model} (${keyInfo.alias}): invalid JSON: ${parsed.error}`);
                await persistTelemetry({
                  db,
                  runId,
                  extraSecrets,
                  entry: {
                    runId,
                    role,
                    tier: activeTier,
                    provider,
                    model,
                    keyAlias: keyInfo.alias,
                    ...usage,
                    latencyMs: totalLatency,
                    cacheHit: false,
                    ok: false,
                    error: parsed.error,
                    promptVersion,
                    skills: skillRefs,
                    request: { role, promptVersion, system: effectiveSystem, user },
                    response: { raw: rawText },
                  },
                  eventPayload: {
                    role,
                    tier: activeTier,
                    provider,
                    model,
                    keyAlias: keyInfo.alias,
                    ...usage,
                    latencyMs: totalLatency,
                    cacheHit: false,
                    ok: false,
                    error: parsed.error,
                  },
                });
                break;
              }
            }

            const finalLatency = Math.max(0, now() - startMs);
            if (!skipCache) {
              await setCachedResponse(
                cacheHash,
                { provider, model, data: parsed.data },
                { db, extraSecrets },
              );
            }

            await persistTelemetry({
              db,
              runId,
              extraSecrets,
              entry: {
                runId,
                role,
                tier: activeTier,
                provider,
                model,
                keyAlias: keyInfo.alias,
                ...usage,
                latencyMs: finalLatency,
                cacheHit: false,
                ok: true,
                promptVersion,
                skills: skillRefs,
                request: { role, promptVersion, system: effectiveSystem, user },
                response: parsed.data,
              },
              eventPayload: {
                role,
                tier: activeTier,
                provider,
                model,
                keyAlias: keyInfo.alias,
                ...usage,
                latencyMs: finalLatency,
                cacheHit: false,
                ok: true,
              },
            });

            return {
              data: parsed.data,
              raw: rawText,
              cached: false,
              role,
              tier: activeTier,
              provider,
              model,
              keyAlias: keyInfo.alias,
              usage,
              latencyMs: finalLatency,
            };
          } catch (err) {
            if (err?.code === 'BUDGET_EXCEEDED' || err?.name === 'AbortError') throw err;
            const latencyMs = Math.max(0, now() - startMs);
            const status = Number(err?.status || err?.response?.status || 0);
            const errMsg = redact(err?.message || String(err), extraSecrets);
            errors.push(`${provider}/${model} (${keyInfo.alias}): ${errMsg}`);

            if (status === 429) {
              pool.markCooldown(provider, keyInfo.alias, parseRetryAfterMs(err, 60_000, now));
            } else if (status === 401 || status === 403) {
              pool.markCooldown(provider, keyInfo.alias, 300_000);
              recordCircuitFailure(provider, errMsg, now);
            } else {
              recordCircuitFailure(provider, errMsg, now);
            }

            await persistTelemetry({
              db,
              runId,
              extraSecrets,
              entry: {
                runId,
                role,
                tier: activeTier,
                provider,
                model,
                keyAlias: keyInfo.alias,
                promptTokens: 0,
                completionTokens: 0,
                latencyMs,
                cacheHit: false,
                ok: false,
                error: errMsg,
                promptVersion,
                skills: skillRefs,
                request: { role, promptVersion, system: effectiveSystem, user },
                response: null,
              },
              eventPayload: {
                role,
                tier: activeTier,
                provider,
                model,
                keyAlias: keyInfo.alias,
                latencyMs,
                cacheHit: false,
                ok: false,
                status: status || undefined,
                error: errMsg,
              },
            });

            // For 404 (bad model) or 5xx/network errors, move to next candidate; for 429/401 try next key.
            if (status !== 429 && status !== 401 && status !== 403) {
              break;
            }
          }
        }
      }

      if (sawInvalidJson && canEscalate && !tiersToTry.includes('smart')) {
        tiersToTry.push('smart');
      }
    }

    const { allRateLimited, retryMs, hasBoundedCooldown } = computeRateLimitState(
      pool,
      llmCfg,
      tiersToTry,
      errors,
    );
    const remainingBudgetMs = maxWaitMs - waitedMs;

    if (
      allRateLimited &&
      hasBoundedCooldown &&
      retryMs > 0 &&
      remainingBudgetMs > 0 &&
      retryMs <= remainingBudgetMs
    ) {
      if (runId && (db || isDbAvailable())) {
        await emit(
          runId,
          {
            type: 'status',
            role,
            payload: {
              state: 'RATE_LIMITED',
              message: `All LLM providers are rate-limited; waiting (~${Math.ceil(retryMs / 1000)}s cooldown).`,
              retryAfterMs: retryMs,
            },
          },
          { db },
        ).catch(() => {});
      }

      await sleep(retryMs, signal);
      waitedMs += retryMs;
      continue;
    }

    if (allRateLimited && runId && (db || isDbAvailable())) {
      await emit(
        runId,
        {
          type: 'status',
          role,
          payload: {
            state: 'RATE_LIMITED',
            message: `All LLM providers are rate-limited; waiting (~${Math.ceil(retryMs / 1000)}s cooldown).`,
            retryAfterMs: retryMs,
          },
        },
        { db },
      ).catch(() => {});
    }

    const finalErr = new Error(
      `All LLM candidates failed for role "${role}" (tier ${baseTier}): ${errors.join(' | ')}`,
    );
    if (allRateLimited) finalErr.code = 'ALL_PROVIDERS_RATE_LIMITED';
    throw finalErr;
  }
}
