import dotenv from 'dotenv';
import util from 'node:util';
import { z } from 'zod';

/**
 * Parse a comma-separated list of API keys into trimmed non-empty strings.
 * @param {string | string[] | undefined} value
 * @returns {string[]}
 */
export function parseKeyList(value) {
  if (Array.isArray(value)) {
    return value.map((v) => String(v).trim()).filter(Boolean);
  }
  if (!value) return [];
  return String(value)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Parse an env boolean string ('1'/'true'/'yes' vs '0'/'false'/'no'/empty).
 * @param {unknown} value
 * @param {boolean} defaultValue
 * @returns {boolean}
 */
function parseEnvBoolean(value, defaultValue) {
  if (value === undefined || value === null || value === '') return defaultValue;
  if (typeof value === 'boolean') return value;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  throw new Error(`Invalid boolean env value: ${normalized}`);
}

const boolSchema = (defaultValue) =>
  z.preprocess((val) => parseEnvBoolean(val, defaultValue), z.boolean());

const intSchema = (defaultValue, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) =>
  z.preprocess(
    (val) => (val === undefined || val === null || val === '' ? defaultValue : Number(val)),
    z.number().int().min(min).max(max),
  );

const floatSchema = (defaultValue, { min = 0, max = 1 } = {}) =>
  z.preprocess(
    (val) => (val === undefined || val === null || val === '' ? defaultValue : Number(val)),
    z.number().min(min).max(max),
  );

const ConfigInputSchema = z.object({
  PORT: intSchema(8080, { min: 1, max: 65535 }),
  HEADLESS: boolSchema(true),

  NVIDIA_API_KEYS: z.string().optional().default(''),
  OPENROUTER_API_KEYS: z.string().optional().default(''),
  GROQ_API_KEYS: z.string().optional().default(''),
  LLM_MOCK: boolSchema(false),
  RUN_LLM_CALL_BUDGET: intSchema(300, { min: 0 }),
  RUN_TOKEN_BUDGET: intSchema(400000, { min: 0 }),

  DATABASE_URL: z.string().optional().default(''),
  APP_SECRET: z.string().optional().default(''),

  ARTIFACTS_DIR: z.string().trim().min(1).optional().default('./data/artifacts'),
  MAX_CONCURRENT_RUNS: intSchema(1, { min: 1 }),
  MAX_PAGES_PER_RUN: intSchema(40, { min: 1 }),
  ACTION_DELAY_MS: intSchema(300, { min: 0 }),
  ASK_USER_TIMEOUT_MS: intSchema(600000, { min: 1000 }),
  RATE_LIMIT_MAX_WAIT_MS: intSchema(65000, { min: 0, max: 300000 }),

  ACCESS_PASSCODE: z.string().optional().default(''),
  RATE_LIMIT_RUNS_PER_HOUR: intSchema(10, { min: 1 }),
  ALLOW_PRIVATE_TARGETS: boolSchema(false),
  VIEWPORT_WIDTH: intSchema(1366, { min: 320 }),
  VIEWPORT_HEIGHT: intSchema(768, { min: 240 }),

  LLM_FAULT_RATE: floatSchema(0, { min: 0, max: 1 }),
});

/**
 * Return a non-secret summary of config suitable for logging.
 * @param {ReturnType<typeof loadConfig>} cfg
 */
export function safeConfigSummary(cfg) {
  return {
    port: cfg.port,
    headless: cfg.headless,
    llmMock: cfg.llmMock,
    runLlmCallBudget: cfg.runLlmCallBudget,
    runTokenBudget: cfg.runTokenBudget,
    artifactsDir: cfg.artifactsDir,
    maxConcurrentRuns: cfg.maxConcurrentRuns,
    maxPagesPerRun: cfg.maxPagesPerRun,
    actionDelayMs: cfg.actionDelayMs,
    askUserTimeoutMs: cfg.askUserTimeoutMs,
    rateLimitMaxWaitMs: cfg.rateLimitMaxWaitMs,
    rateLimitRunsPerHour: cfg.rateLimitRunsPerHour,
    allowPrivateTargets: cfg.allowPrivateTargets,
    viewportWidth: cfg.viewportWidth,
    viewportHeight: cfg.viewportHeight,
    llmFaultRate: cfg.llmFaultRate,
    providers: {
      nvidiaKeyCount: cfg.nvidiaApiKeys.length,
      openrouterKeyCount: cfg.openrouterApiKeys.length,
      groqKeyCount: cfg.groqApiKeys.length,
    },
    hasDatabaseUrl: Boolean(cfg.databaseUrl),
    hasAppSecret: Boolean(cfg.appSecret),
    hasAccessPasscode: Boolean(cfg.accessPasscode),
  };
}

/**
 * Assemble a Postgres connection URL from standard PG* environment variables
 * when DATABASE_URL is unset (e.g. Infriqa Managed Postgres secrets).
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function buildDatabaseUrlFromPgEnv(env = process.env) {
  const host = String(env?.PGHOST || '').trim();
  const user = String(env?.PGUSER || '').trim();
  const database = String(env?.PGDATABASE || '').trim();
  if (!host || !user || !database) return '';

  const rawPort = String(env?.PGPORT || '').trim();
  const port = rawPort || '5432';
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error(`Invalid PGPORT value: ${rawPort}`);
  }

  const password = env?.PGPASSWORD !== undefined ? String(env.PGPASSWORD) : '';
  const sslMode = String(env?.PGSSLMODE || '').trim();
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const auth = password
    ? `${encodeURIComponent(user)}:${encodeURIComponent(password)}`
    : encodeURIComponent(user);
  const query = sslMode ? `?sslmode=${encodeURIComponent(sslMode)}` : '';

  return `postgresql://${auth}@${formattedHost}:${port}/${encodeURIComponent(database)}${query}`;
}

/**
 * Load and validate configuration from environment variables (and optionally .env).
 * @param {Record<string, string | undefined>} [env]
 * @param {{ loadDotenv?: boolean }} [options]
 */
export function loadConfig(env = process.env, { loadDotenv = true } = {}) {
  if (loadDotenv) {
    dotenv.config({ quiet: true });
  }

  const parsed = ConfigInputSchema.parse(env);
  const explicitDatabaseUrl = parsed.DATABASE_URL.trim();
  const databaseUrl = explicitDatabaseUrl || buildDatabaseUrlFromPgEnv(env);

  const config = {
    port: parsed.PORT,
    headless: parsed.HEADLESS,
    nvidiaApiKeys: parseKeyList(parsed.NVIDIA_API_KEYS),
    openrouterApiKeys: parseKeyList(parsed.OPENROUTER_API_KEYS),
    groqApiKeys: parseKeyList(parsed.GROQ_API_KEYS),
    llmMock: parsed.LLM_MOCK,
    runLlmCallBudget: parsed.RUN_LLM_CALL_BUDGET,
    runTokenBudget: parsed.RUN_TOKEN_BUDGET,
    databaseUrl,
    appSecret: parsed.APP_SECRET,
    artifactsDir: parsed.ARTIFACTS_DIR,
    maxConcurrentRuns: parsed.MAX_CONCURRENT_RUNS,
    maxPagesPerRun: parsed.MAX_PAGES_PER_RUN,
    actionDelayMs: parsed.ACTION_DELAY_MS,
    askUserTimeoutMs: parsed.ASK_USER_TIMEOUT_MS,
    rateLimitMaxWaitMs: parsed.RATE_LIMIT_MAX_WAIT_MS,
    accessPasscode: parsed.ACCESS_PASSCODE,
    rateLimitRunsPerHour: parsed.RATE_LIMIT_RUNS_PER_HOUR,
    allowPrivateTargets: parsed.ALLOW_PRIVATE_TARGETS,
    viewportWidth: parsed.VIEWPORT_WIDTH,
    viewportHeight: parsed.VIEWPORT_HEIGHT,
    llmFaultRate: parsed.LLM_FAULT_RATE,
  };

  Object.defineProperty(config, util.inspect.custom, {
    value: () => `PhageConfig ${util.inspect(safeConfigSummary(config))}`,
    enumerable: false,
  });

  Object.defineProperty(config, 'toJSON', {
    value: () => safeConfigSummary(config),
    enumerable: false,
  });

  return Object.freeze(config);
}

let cachedConfig = null;

/**
 * Get cached singleton config (loads on first access).
 */
export function getConfig() {
  if (!cachedConfig) {
    cachedConfig = loadConfig();
  }
  return cachedConfig;
}

/**
 * Reset cached singleton config (intended for tests).
 */
export function resetConfig() {
  cachedConfig = null;
}
