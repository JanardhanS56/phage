# Phage – Complete Codebase Map

Phage is a Node 20+ ES-module AI QA engineer (Express + Playwright + Postgres + multi-provider OpenAI-compatible LLM router + vanilla HTML/CSS/JS UI).

## 1. End-to-End Request & Pipeline Flow

1. **HTTP / UI Intake**: `web/index.html` + `web/js/new-run.js` → `POST /api/runs` (`src/server/routes.js`).
   - Enforces `ACCESS_PASSCODE` (`src/security/passcode.js`), per-IP rate limit (`src/security/ratelimit.js`), `authorization_confirmed=true`, and SSRF checks (`src/security/ssrf.js`).
   - Calls `ingestAndSaveSpecs` (`src/spec/ingest.js`) → stores normalized `specs.requirements` → enqueues run (`src/server/queue.js`).
2. **Orchestrator State Machine** (`src/orchestrator/run.js`, `states.js`, `events.js`, `ask.js`):
   - `INTAKE` → `EXPLORE` (`crawlSite` + `authenticateRole` + `buildSiteMap`) → `PLAN` (`generatePlan`) → `EXECUTE` (`runTestSuite`) → `TRIAGE` (`triageFailures`) → `REPORT` (`buildReports`) → `DONE` (or `FAILED` / `CANCELLED`).
   - If `mode === 'replay'` or `replay_of` is set: clones `test_cases` from the source run and jumps straight to `EXECUTE` (`0` planner calls).
   - Every step emits redacted events through `emit()` (`src/orchestrator/events.js`) to `agent_events` and SSE subscribers (`src/server/sse.js`).
3. **Browser Execution Ladder** (`src/browser/` + `src/executor/`):
   - Observations use compact ARIA snapshots with ephemeral `eN` refs (`src/browser/snapshot.js`).
   - Actions are Zod-validated JSON (`ActionSchema` in `src/browser/actions.js`), executed without `eval`.
   - Step resolution order in `src/executor/run-test.js`: exact semantic locator (`locate.js`) → fuzzy accessible-name match (`locate.js`) → LLM `healer` (`heal.js`) → LLM `operator` (`operator.js`) for `intent`-only steps.
   - Passive detectors (`detectors.js`, `secret-scan.js`) run on every page load/action (`pageerror`, `console.error`, `requestfailed`, `http_4xx`/`http_5xx`, broken images, dead links, `@axe-core/playwright`, JS bundle secret scan).
4. **Triage & Reports** (`src/triage/triage.js`, `src/report/`):
   - Reruns failed tests up to 2× to detect `flaky`; classifies confirmed failures via `triage` LLM (`app_bug`, `bad_test`, `env_issue`); merges + deduplicates with passive findings (`dedupeFindings`).
   - Generates `report.json`, `report.md`, and `report.html` artifacts (`src/report/build.js`).

---

## 2. Directory & Module Index

### Core Config, Logging & Security
- `src/config.js`: `loadConfig`, `getConfig`, `safeConfigSummary`, `parseKeyList`, `buildDatabaseUrlFromPgEnv` — Zod-validated env config (`PORT`, `DATABASE_URL` + `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER`/`PGPASSWORD`/`PGSSLMODE` fallback, `NVIDIA_API_KEYS`, `OPENROUTER_API_KEYS`, `GROQ_API_KEYS`, `ACCESS_PASSCODE`, `APP_SECRET`, `ARTIFACTS_DIR`, `RATE_LIMIT_MAX_WAIT_MS`, budgets, rate limits, `LLM_MOCK`, `LLM_FAULT_RATE`).
- `src/logger.js`: `createLogger`, `logger`, `setRedactor` — structured JSON stdout logger with `redact()`.
- `src/security/passcode.js`: `ACCESS_PASSCODE` cookie gate (`phage_session` HMAC-SHA256 via `APP_SECRET`, `/login.html`, `/api/auth/*`, exempts `/healthz`).
- `src/security/ratelimit.js`: `rateLimitRuns`, `rateLimitAuth` (`429` + `Retry-After`).
- `src/security/ssrf.js`: `assertSafeTargetUrl`, `assertSafeNavigationChain`, `isBlockedIp` (blocks localhost/private/CGNAT/link-local/metadata + DNS re-checks unless `ALLOW_PRIVATE_TARGETS=1`).

### Server, SSE & Queue (`src/server/`)
- `src/server/index.js`: `createApp`, `startServer`, `recoverStaleRuns` — Express + Helmet, `GET /healthz`, static `web/`, startup stale-run recovery.
- `src/server/routes.js`: `registerRoutes` — REST endpoints (including `rateLimit` live-overlay hydration in `GET /api/runs/:id`):
  - `POST /api/runs`, `GET /api/runs`, `GET /api/runs/:id`, `GET /api/runs/:id/events`
  - `POST /api/runs/:id/answer`, `POST /api/runs/:id/cancel`, `POST /api/runs/:id/test-ask`
  - `GET /api/artifacts/:id`, `GET /api/runs/:id/report`, `PATCH /api/findings/:id`
  - `GET /api/runs/:id/diagnostics`, `GET /api/system/status`, `GET /api/ops/summary`, `GET /metrics`
- `src/server/sse.js`: `handleSse`, `broadcast` — replays `agent_events` from `?since=<seq>` + 15s heartbeats.
- `src/server/queue.js`: `createRunQueue`, `enqueueRun`, `cancelRun`, `getQueueStatus` — FIFO concurrency (`MAX_CONCURRENT_RUNS`) + `MAX_QUEUE_SIZE` `429` protection.

### Orchestrator (`src/orchestrator/`)
- `src/orchestrator/run.js`: `executeRun` — full pipeline (`INTAKE` → `EXPLORE` → `PLAN` → `EXECUTE` → `TRIAGE` → `REPORT` → `DONE`) + `replay` + `explore_only` + `inspectPage` test hook.
- `src/orchestrator/states.js`: `STATES`, `ALLOWED_TRANSITIONS`, `transition`.
- `src/orchestrator/events.js`: `emit`, `subscribe` — monotonic `seq`, `redact()`, persists `agent_events`, pushes SSE.
- `src/orchestrator/ask.js`: `askUser`, `submitUserAnswer`, `triggerTestAsk`, `registerRunVault`, `getRunVault`, `clearRunVault` — routes `kind: "credentials"` strictly into in-memory vault (supports `{ skip: true }` / blank skip).
- `src/orchestrator/errors.js`: `classifyNavigationError`, `detectBotBlockSignals`, `getMissingLlmKeysStatus`.

### Database (`db/` & `src/db/`)
- `db/migrations/001_init.sql`: 13 tables (`projects`, `experiments`, `runs`, `specs`, `site_pages`, `test_cases`, `test_results`, `findings`, `agent_events`, `llm_calls`, `llm_cache`, `artifacts`, `schema_migrations`).
- `src/db/pool.js`: `getDatabaseUrl`, `buildPoolConfig`, `createPool`, `getPool`, `query`, `withTransaction`.
- `src/db/migrate.js`: `migrate` (`npm run migrate`).
- `src/db/redact.js`: `redact`, `setVaultValuesProvider` — scrubs secrets/passwords/tokens while preserving `{{cred.<role>.<field>}}`.
- `src/db/repo.js`: all CRUD/query helpers (`createRun`, `updateRun`, `getRun`, `listRuns`, `insertSpec`, `upsertSitePage`, `insertTestCase`, `listTestCases`, `insertArtifact`, `insertResult`, `insertFinding`, `labelFinding`, `updateFindingMatch`, `insertEvent`, `listEvents`, `insertLlmCall`, `getLlmCache`, `setLlmCache`, `markStaleRunsInterrupted`, etc.).

### LLM Router, Key Pool & Prompts (`src/llm/`, `config/`, `prompts/`, `skills/`)
- `config/llm.json`: provider base URLs (`nvidia`, `openrouter`, `groq`), tier candidate lists (`fast`, `smart`, `vision`), role-to-tier map, escalation & temperatures.
- `src/llm/router.js`: `complete` — cache lookup, `LLM_MOCK=1` fixtures (`tests/fixtures/llm/*.json`), key rotation, cross-provider fallback, JSON repair retry, tier escalation, circuit breaker, `AbortSignal`-aware bounded rate-limit auto-wait (`waitOnRateLimitMs`), `LLM_FAULT_RATE` fault injection, `llm_calls` persistence.
- `src/llm/providers.js`: OpenAI SDK client factory, multimodal message builder, `listProviderModels`.
- `src/llm/keypool.js`: per-key RPM token bucket, round-robin, `429` cooldown (`Retry-After`), `provider#N` aliases.
- `src/llm/json.js`: `stripJsonFences`, `parseAndValidateJson`, `buildRepairPrompt`.
- `src/llm/cache.js`: `sha256` cache backed by `llm_cache` + in-memory fallback.
- `src/llm/budget.js`: per-run `RUN_LLM_CALL_BUDGET` & `RUN_TOKEN_BUDGET`.
- `src/llm/skills.js`: loads `skills/*.md` frontmatter and selects context-relevant skills.
- `prompts/`: `spec_normalizer.md`, `planner.md`, `operator.md`, `healer.md`, `triage.md`, `vision_spec.md`.
- `skills/`: `assertion-writing.md`, `form-testing.md`, `login-flow.md`, `negative-testing.md`, `persistence-testing.md`, `spa-navigation.md`, `triage-guide.md`.

### Browser, Explorer, Planner, Executor, Spec, Triage, Report
- `src/browser/`: `session.js` (Playwright launch/contexts/screenshots/traces), `snapshot.js` (ARIA tree + `eN` refs + diff), `actions.js` (`ActionSchema` + `executeAction`), `vault.js` (`{{cred.role.field}}` substitution), `guards.js` (origin/destructive/rate/page caps), `secret-scan.js`, `detectors.js`.
- `src/spec/`: `ingest.js`, `normalize.js`, `parsers/{gherkin,user-stories,markdown,text,pdf,docx,openapi,spreadsheet,image}.js`.
- `src/explorer/`: `crawl.js` (`crawlSite`), `login-detect.js` (`detectLoginWall`), `auth.js` (`authenticateRole`), `sitemap.js` (`buildSiteMap`).
- `src/planner/`: `schema.js` (Zod schemas, disallows `ref` in persisted tests), `postprocess.js` (`sanitizeTitleTextAssertions`, `dedupeTests`, `capTestsByLimit`), `plan.js` (`generatePlan`).
- `src/executor/`: `locate.js` (exact + fuzzy match), `heal.js` (`healLocator`), `operator.js` (`runOperator`), `run-test.js` (`runTestCase`, `runTestSuite`, attempt-scoped failure screenshots).
- `src/triage/triage.js`: `dedupeFindings` (site-wide passive grouping + page labels), `triageFailures`.
- `src/report/`: `build.js` (`assembleReportData`, `dedupeScreenshots`, `dedupeReportArtifacts`, `buildReports`), `templates/{html,markdown}.js`.

### Operations, Evaluation, Dataset Export & Scripts
- `src/ops/`: `metrics.js` (`getOpsSummary`, `getPrometheusMetrics`), `diagnostics.js` (`getRunDiagnostics`).
- `src/eval/`: `metrics.js`, `evaluate.js` (`npm run eval`), `aggregate.js` (`node src/eval/aggregate.js`).
- `src/export/dataset.js`: `exportDataset` (`npm run export:dataset`) — exports `consent_training = true` runs with site-level `train`/`val` splits and PII/secret scrubbing.
- `benchmarks/`: `satvam.json`, `specs/satvam.md`, `train-resque.json`, `README.md`.
- `scripts/`: `models-check.js` (`npm run models:check`), `llm-ping.js` (`npm run llm:ping`).

### Web Frontend (`web/`, vanilla HTML/CSS/JS, no build step)
- `web/styles/tokens.css`, `web/styles/app.css` (palette: pale yellow 60%, black 30%, white 10%).
- `web/index.html` + `web/js/new-run.js` (new run form, spec upload, missing-keys `#system-banner`).
- `web/run.html` + `web/js/run.js` (live SSE log, filters, screenshot frame, `ask_user` modal, `RATE_LIMITED` banner + reload hydration, diagnostics download).
- `web/report.html` + `web/js/report.js` (findings, human label `PATCH /api/findings/:id`, coverage, test table, JSON/MD/HTML download).
- `web/history.html` + `web/js/history.js` (past runs + replay).
- `web/ops.html` + `web/js/ops.js` (metrics, key pool & circuit breaker health).
- `web/login.html` + `web/js/login.js` (`ACCESS_PASSCODE` unlock).

### Tests (`tests/`, `vitest.config.js`) & Agent Customizations (`.agents/`)
24 Vitest files (`87` tests passing offline under `$env:DATABASE_URL=' '; $env:LLM_MOCK='1'; npm test` with `vitest.config.js` `maxWorkers: 2`, `testTimeout: 45_000`, `hookTimeout: 30_000`):
- Unit/security: `config`, `redact`, `db`, `ssrf`, `ratelimit`, `passcode`, `events`, `sse`, `queue`, `llm`, `spec`, `spec-extra`, `planner`, `eval`, `export`, `error-polish`.
- Integration/Playwright: `server`, `orchestrator`, `browser`, `explorer`, `executor`, `triage-report`, `ops`, `e2e-phase2`.
- Workspace skill: `.agents/skills/phage-verify-and-triage/SKILL.md`.
