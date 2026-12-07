# PROGRESS

Agent: append one entry per completed phase.

## Phase N – <name> (date)
- Done:
- How to run:
- New dependencies:
- Known gaps:

---

## Open items (ask the user, do not guess)
- Infriqa deployment requirements: build method (Dockerfile or buildpack), memory/CPU limits, persistent volumes, env var handling, request timeout for long-lived SSE connections.
- Unstop challenge rules/deadline/evaluation criteria (not readable from the share link).
- Verified in Phase 4 (`npm run models:check` + `config/llm.json`): NVIDIA, OpenRouter, and Groq keys are configured and verified; `openrouter` chat & `vision` image calls remain to be exercised in Phases 8–10.
- Which real sites will be used as benchmarks and whether bugs can be planted in them. Initial test targets confirmed: `https://satvam.vercel.app/` and `https://train-resque.vercel.app` (planted-bug branches/credentials TBD in Phases 8–12).
- Infriqa Phase 2 Deploy/Operate instructions (paste when published).
- Confirm Unstop registration (deadline was 5 Dec) and Infriqa account.

## Phase 0 – Setup (2026-12-07)
- Done: Installed dependencies and Playwright Chromium; implemented `src/config.js` (`.env` loading, comma-separated key parsing, zod-validated defaults, safe non-secret summary), `src/logger.js` (structured JSON logs, redaction hook, `runId`/child support), `src/server/index.js` (Express + Helmet, `GET /healthz`, static `web/`, graceful shutdown), exported `"not implemented"` stubs across remaining modules, and unit tests in `tests/config.test.js`.
- How to run: `npm test` (5 tests passing) and `npm start` (serves `GET /healthz` on port 8080 by default).
- New dependencies: `express` (`^5.3.0`), `helmet` (`^8.3.0`), `playwright` (`^1.65.2`), `@axe-core/playwright` (`^4.14.1`), `openai` (`^7.71.0`), `zod` (`^4.6.7`), `pg` (`^8.23.1`), `dotenv` (`^18.0.10`), `multer` (`^2.5.0`); dev: `vitest` (`^5.1.2`).
- Known gaps: `Dockerfile` still references Playwright `v1.49.0-jammy` while `package.json` installed `playwright@^1.65.2` (to align in Phase 3); `web/` HTML/CSS pages and Phase 1+ modules are stubs.

## Phase 1 – Database (2026-12-07)
- Done: Linked Neon Postgres (`red-darkness-51175880`, branch `production`) into `.env`; implemented `src/db/pool.js` (`pg` Pool with Neon SSL handling and missing `DATABASE_URL` guard), `src/db/migrate.js` (ordered SQL migrations tracked in `schema_migrations`), `src/db/redact.js` (redacts vault values, API keys, auth headers, DB credentials, and password-like fields while preserving `{{cred.*}}` placeholders), `src/db/repo.js` (table repository helpers calling `redact()` on all writes), plus unit tests in `tests/redact.test.js` and `tests/db.test.js`. Verified `npm run migrate` created all 13 tables on Neon.
- How to run: Set `DATABASE_URL` in `.env`, run `npm run migrate`, and run `npm test` (15 tests passing).
- New dependencies: None (uses existing `pg` and `vitest`).
- Known gaps: Integration tests in `tests/db.test.js` use a mocked `pg` pool (`TEST_DATABASE_URL` not configured for isolated CI DB runs yet); `src/logger.js` still uses its built-in `defaultRedact` until wired with vault in Phase 2/5.

## Phase 2 – Server, events, UI shell (2026-12-07)
- Done: Implemented `src/orchestrator/events.js` (per-run monotonic `seq`, redaction, `agent_events` persistence, live pub/sub), `src/orchestrator/states.js` & `src/orchestrator/run.js` (state transitions, Playwright placeholder open + ARIA snapshot + screenshot artifact, `ask_user` pause/answer/test-ask), `src/server/sse.js` (DB replay from `?since=seq` and 15s heartbeat), `src/server/queue.js` (`MAX_CONCURRENT_RUNS` FIFO queue + cancellation), `src/server/routes.js` & `src/server/index.js` (`POST /api/runs` multipart/JSON with `authorization_confirmed` guard, `GET /api/runs`, `GET /api/runs/:id`, `GET /api/runs/:id/events`, `POST /api/runs/:id/answer`, `POST /api/runs/:id/cancel`, `POST /api/runs/:id/test-ask`, `GET /api/artifacts/:id`, `redact()` wired into `logger.js`), DB read helpers in `src/db/repo.js`, and vanilla UI pages (`web/index.html`, `web/run.html`, `web/history.html`, `web/styles/app.css`, `web/js/*.js`) strictly using `web/styles/tokens.css`. Added unit & Playwright E2E tests (`tests/events.test.js`, `tests/sse.test.js`, `tests/orchestrator.test.js`, `tests/queue.test.js`, `tests/server.test.js`, `tests/e2e-phase2.test.js`).
- How to run: Ensure `DATABASE_URL` is migrated (`npm run migrate`), run `npm test` (9 files, 29 tests passing), and run `npm start` then open `http://localhost:8080`.
- New dependencies: None.
- Known gaps: Security gates (`ACCESS_PASSCODE`, per-IP rate limiting, SSRF guard) and `Dockerfile` alignment belong to Phase 3; `web/report.html` and `web/ops.html` remain empty placeholders for Phases 10 and 11; credentials submitted via `ask_user` are redacted and not yet stored in `src/browser/vault.js` (Phase 5).

## Phase 3 – Deploy skeleton, security, CI (2026-12-07)
- Done: Implemented `src/security/ssrf.js` (blocks non-http(s) schemes, localhost, `.local`/`.internal`, loopback/private/CGNAT/link-local/metadata IPv4 & IPv6 including IPv4-mapped IPv6, DNS private-IP resolution, and redirect/Playwright navigation hops unless `ALLOW_PRIVATE_TARGETS=1`), `src/security/ratelimit.js` (per-IP fixed-window `rateLimitRuns` and `rateLimitAuth` with `429` + `Retry-After`), and `src/security/passcode.js` (`ACCESS_PASSCODE` gate on UI/API exempting `/healthz`, timing-safe SHA-256 comparison, HMAC-signed `HttpOnly` `phage_session` cookie, `/login.html` + `/api/auth/*`). Wired all three into `src/server/index.js`, `src/server/routes.js`, and `src/orchestrator/run.js`. Updated `Dockerfile` (`mcr.microsoft.com/playwright:v1.65.2-noble`, `/healthz` `HEALTHCHECK`, `npm run migrate && npm start`), added `.dockerignore`, wrote `docs/DEPLOY.md`, and added `tests/ssrf.test.js`, `tests/ratelimit.test.js`, `tests/passcode.test.js` (plus SSRF route check in `tests/server.test.js`).
- How to run: `npm test` (12 files, 38 tests passing, including CI-simulated `DATABASE_URL=' ' LLM_MOCK='1'`); set `ACCESS_PASSCODE` and `APP_SECRET` in `.env` and run `npm start` to verify the passcode gate locally.
- New dependencies: None.
- Known gaps: Live deployment on Infriqa Managed hosting (and verifying the live HTTPS URL, volume mount, and SSE idle timeout) is deferred by user decision until core agent phases are built; local Docker CLI is not installed on this Windows host, so container build verification relies on GitHub Actions `.github/workflows/ci.yml`.

## Phase 3.5 – Pre-LLM Hardening (2026-12-07)
- Done: Added `markStaleRunsInterrupted()` in `src/db/repo.js` and `recoverStaleRuns()` on server startup in `src/server/index.js` so runs left `running` or `waiting_user` after a restart are marked `failed` cleanly; added container-safe Chromium launch flags (`--disable-dev-shm-usage`, plus `--no-sandbox`/`--disable-setuid-sandbox` in production) in `src/orchestrator/run.js`; synced `runStatus` in `ANSWERED` SSE payloads (`src/orchestrator/run.js` + `web/js/run.js`); added a header `Lock` button in `web/js/common.js` when `ACCESS_PASSCODE` is enabled; updated `tests/db.test.js`, `tests/orchestrator.test.js`, and `tests/passcode.test.js`, and recorded initial benchmark targets in `docs/PROGRESS.md`.
- How to run: `npm test` (12 files, 38 tests passing with `DATABASE_URL=' ' LLM_MOCK='1'`); `npm start`.
- New dependencies: None.
- Known gaps: Live Infriqa deployment remains deferred until core agent phases are complete.

## Phase 4 – LLM router and skills loader (2026-12-07)
- Done: Implemented `src/llm/providers.js` (OpenAI SDK clients per provider base URL, multimodal message builder, `GET /models` listing), `src/llm/keypool.js` (per-key RPM token bucket, round-robin, `Retry-After` cooldowns, non-enumerable key values with `provider#N` aliases), `src/llm/json.js` (fence stripping, Zod validation, single repair prompt), `src/llm/cache.js` (`sha256` cache via `llm_cache` with offline memory fallback), `src/llm/budget.js` (per-run call/token limits and `BudgetExceeded`), `src/llm/skills.js` (loads `skills/*.md` frontmatter and selects context-relevant skills), and `src/llm/router.js` (`complete()` with cache, `LLM_MOCK=1` fixtures in `tests/fixtures/llm/*.json`, key rotation, cross-provider fallback, JSON repair retry, `fast`→`smart` escalation, provider circuit breaker, `LLM_FAULT_RATE` injection, redacted `llm_calls` persistence, and `llm_call` events). Implemented `scripts/models-check.js` and `scripts/llm-ping.js`, verified live models across NVIDIA, OpenRouter, and Groq, updated `config/llm.json`, and added 9 unit tests in `tests/llm.test.js`.
- How to run: `npm test` (13 files, 47 tests passing, including CI mode `DATABASE_URL=' ' LLM_MOCK='1' npm test`); with live keys in `.env`, run `npm run models:check` and `node scripts/llm-ping.js`.
- New dependencies: None (uses existing `openai` and `zod`).
- Known gaps: Only `groq#1` (`openai/gpt-oss-20b`) and `nvidia#1` (`nvidia/nemotron-3.5-super-vl-120b-a12b`) were invoked via `llm-ping.js` (all 3 provider keys passed `models:check`); `openrouter` chat completion and `vision` image payloads remain to be exercised in Phase 7+/10.

## Phase 5 – Browser layer and passive detectors (2026-12-07)
- Done: Implemented `src/browser/session.js` (Chromium launcher with container-safe args, isolated per-role `BrowserContext` with 5s action timeout, SSRF navigation route guard, screenshot and trace artifact helpers), `src/browser/snapshot.js` (`captureSnapshot` via ARIA tree with ephemeral `eN` refs, password-field masking, capped text excerpt, diff vs previous snapshot, and `resolveRef` locator mapping), `src/browser/actions.js` (Zod-validated `ActionSchema` interpreter for `navigate`, `click`, `fill`, `select`, `check`, `press`, `hover`, `scroll`, `wait`, `back`, `assert`, plus control actions, converting `ref` actions into semantic locators without `eval`), `src/browser/vault.js` (in-memory credential store, `{{cred.role.field}}` substitution, `bindVaultRedaction`), `src/browser/guards.js` (origin allowlist, destructive-action detector, action delay rate limiter, page/action/time caps), `src/browser/secret-scan.js` (same-origin JS bundle + inline script scanner with first-4/last-2 char masking), and `src/browser/detectors.js` (`pageerror`, `console.error`, `requestfailed`, same-origin `HTTP >= 400` / `asset_404` path-casing hint, broken images, dead internal links, `@axe-core/playwright` serious/critical violations, and secret leaks). Added local HTML fixtures in `tests/fixtures/browser/` and 5 integration tests in `tests/browser.test.js`.
- How to run: `npm test` (14 files, 52 tests passing, including CI mode `DATABASE_URL=' ' LLM_MOCK='1' npm test`).
- New dependencies: None (uses existing `playwright`, `@axe-core/playwright`, and `zod`).
- Known gaps: Orchestrator (`src/orchestrator/run.js`) still runs the Phase 2 placeholder inspection until Phases 7–9 wire in Explorer, Planner, and Executor.

## Phase 6 – Spec ingestion (core formats) (2026-12-07)
- Done: Implemented deterministic structured parsers (`src/spec/parsers/gherkin.js`, `user-stories.js`, `markdown.js`, `text.js`), `src/spec/normalize.js` (`chunkSpecText`, `finalizeRequirements` producing `R1..Rn` with `source` and `confidence`, and LLM extraction via `spec_normalizer` + `prompts/spec_normalizer.md` for unstructured prose), and `src/spec/ingest.js` (`ingest`, `ingestAndSaveSpecs`, `exploratory_nospec` fallback when no spec is supplied). Wired `ingestAndSaveSpecs` into `POST /api/runs` (`src/server/routes.js`) to store normalized `requirements` in `specs` and emit `SPEC_INGESTED` events. Aligned `tests/fixtures/llm/spec_normalizer.json`, added fixtures in `tests/fixtures/spec/`, and added 3 test suites in `tests/spec.test.js`.
- How to run: `npm test` (15 files, 55 tests passing, including CI mode `DATABASE_URL=' ' LLM_MOCK='1' npm test`).
- New dependencies: None.
- Known gaps: Phase 13 extra formats (`.pdf`, `.docx`, OpenAPI `.json/.yaml`, `.csv/.xlsx`, mockup images) are not implemented yet.

## Phase 7 – Explorer, auth and ask_user (2026-12-07)
- Done: Extracted `src/orchestrator/ask.js` (`askUser`, `triggerTestAsk`, `submitUserAnswer`, `getPendingAsk`, `registerRunVault`/`clearRunVault`) so `kind: "credentials"` answers go strictly into the run's in-memory vault and are redacted from events/logs; implemented `src/explorer/login-detect.js` (password field, login URL/redirect, `401`/`403`, sign-up, and forgot-password detection), `src/explorer/auth.js` (`authenticateRole` using `login-flow` skill + bounded operator loop with fast→smart escalation and max 2 credential attempts), `src/explorer/crawl.js` (`crawlSite` BFS same-origin crawl respecting `MAX_PAGES_PER_RUN` and guards, SPA `pushState` tab discovery, per-page passive detectors, `site_pages`/`findings` persistence, and `page_visited`/`form_discovered` events), and `src/explorer/sitemap.js` (`buildSiteMap` with one fast-tier `explorer` LLM summary). Added `"explorer": "fast"` to `config/llm.json`, `tests/fixtures/llm/explorer.json`, aligned `tests/fixtures/llm/operator.json`, and added 3 acceptance tests in `tests/explorer.test.js` proving post-login crawl, passive findings, and zero password leakage across events/logs/DB/`llm_calls`.
- How to run: `npm test` (16 files, 58 tests passing, including CI mode `DATABASE_URL=' ' LLM_MOCK='1' npm test`).
- New dependencies: None.
- Known gaps: Live crawl verification against external benchmark targets (`https://satvam.vercel.app/` and `https://train-resque.vercel.app`) and full orchestrator pipeline wiring are deferred to Phases 8–12.

## Phase 8 – Planner (2026-12-07)
- Done: Implemented `src/planner/schema.js` (`LocatorSchema`, `StepSchema`, `TestCaseSchema`, `TestSuiteSchema`, `PlannerRawResponseSchema`, `validateTestCase`, `validateTestSuite` per BASEPLAN section 4, rejecting `ref` and enforcing semantic locators, step `intent`, `assert` presence, and `navigate`/role preconditions while normalizing harmless step shape quirks), `src/planner/postprocess.js` (`dedupeTests`, `capTestsByLimit` defaulting to `maxTests=25` with requirement-breadth priority, `ensureUniqueLocalIds`, `reconcileRequirementCoverage`), and `src/planner/plan.js` (`generatePlan` injecting relevant skills via `src/llm/router.js`, inferring `source: "inferred"` requirements from the site map in `exploratory_nospec` mode, logging/emitting `warning` events for dropped tests, persisting `test_cases` and inferred `specs`, and emitting `REQUIREMENTS_INFERRED`/`intent`/`PLAN_READY` events). Updated `prompts/planner.md` (v3), aligned `tests/fixtures/llm/planner.json` and `tests/llm.test.js`, and added 4 unit/integration tests in `tests/planner.test.js`. Verified live end-to-end against `https://satvam.vercel.app/` with live Neon Postgres (`49f30702-411a-4353-9fdc-e09c91c819b8`, 3 pages crawled, 6 inferred requirements, 4 persisted `test_cases` via `groq`/`openai/gpt-oss-120b`, 0 dropped, 2 skipped).
- How to run: `npm test` and `$env:DATABASE_URL=' '; $env:LLM_MOCK='1'; npm test` (17 files, 62 tests passing).
- New dependencies: None (uses existing `zod`).
- Known gaps: Executor (`src/executor/*`), replay mode, and full `INTAKE → AUTH → EXPLORE → PLAN → EXECUTE` orchestration in `src/orchestrator/run.js` are deferred to Phase 9.
