# Phage – Improvements Phase Guide

All initial build phases (`0`–`14` + `3.5`), Backlog Issues (`2`, `3`, `4`, `5`, and Issue `1` code/smoke), Debugging & Optimization Bugs (`A`–`E`), **Improvements Tracks 1–3**, **Report Clarity & Noise Suppression**, and **Frontend Design System & UX Polish** are complete on `main` (`25` test files / `100` tests passing offline via `$env:DATABASE_URL=' '; $env:LLM_MOCK='1'; npm test`).

The project is ready for **Live Optimisation & Real-Time Website Verification**: deploying `main` to Infriqa (and running local `npm start` against real sites), collecting fresh `phage-report-*.md` / `phage-diagnostics-*.json` outputs, and targeting any remaining latency, accuracy, or reliability gaps.

---

## 1. Report-Driven Analysis Protocol (When Only `.md` Report Is Available)

Even when only a downloaded `phage-report-<id>.md` file is pasted in chat (without `phage-diagnostics-<id>.json`):
1. Extract the **Run ID** (`run.id`), **Target URL**, **Mode**, **Summary** (`pagesVisited`, `testsTotal`, `passed`, `failed`, `heals`, `findingsTotal`), **Findings**, **Requirement Coverage**, **Test Results**, and **Cost Breakdown** from the Markdown report.
2. When Postgres (`DATABASE_URL` / Neon) or live `https://phage-dev.infriqa.ai/` is accessible, reconstruct full run diagnostics directly from DB/API without needing a separate JSON download:
   - Live API: `GET /api/runs/<runId>/diagnostics` (`src/ops/diagnostics.js`: `timingsPerState`, `llmSummary`, `heals`, `errors`, last 40 `events`) and `GET /api/runs/<runId>/report?format=json`.
   - Postgres tables (`db/migrations/001_init.sql`): `runs`, `specs`, `site_pages`, `test_cases`, `test_results`, `findings`, `agent_events`, `llm_calls`, `llm_cache`, `artifacts`.
3. Classify every gap in the report before editing code:
   - **Agent quality / architecture**: missed flows, weak `exploratory_nospec` requirements, brittle locators, slow `operator`/`healer` loops, noisy or misclassified `triage` verdicts.
   - **Latency / API key throughput**: slow providers/models in `config/llm.json`, sequential bottlenecks, or underutilized provider keys.
   - **DB / state complexity**: redundant queries, duplicated persistence across stages, cache misses, or missing indexes/columns (use additive `db/migrations/002_*.sql` if schema changes are needed).

---

## 2. Core Optimization Tracks for This Phase

### Track 1: Agent Architecture Simplification & Accuracy (Completed `2026-12-09`)
- **Explorer (`src/explorer/`)**: `crawlSite` (`crawl.js`), `authenticateRole` (`auth.js`), `buildSiteMap` (`sitemap.js`), `detectLoginWall` (`login-detect.js`). Preserved `ariaSnapshot`, `controls`, and `links` into `compactSiteMapForPlanner`, added standalone form/control extraction outside `<form>`, SPA loading settle, crashed-page recovery, and `screenshot-1` reuse.
- **Planner (`src/planner/`)**: `prompts/planner.md` (v4), `skills/*.md`, `generatePlan` (`plan.js`), `postprocess.js` (`sanitizeTitleTextAssertions`, `dedupeTests`, `capTestsByLimit`). Improved `exploratory_nospec` inference coverage and validity.
- **Executor & Triage (`src/executor/`, `src/triage/`, `src/report/`)**: Skipped redundant 3rd deterministic failure reruns (`isDeterministicRepeatFailure`), suppressed generic `"Failed to load resource: ... 4xx/5xx"` `console_error` duplicates, isolated HTTP `429` under `rate_limit` (`info`), stripped Playwright `Call log:` traces from `dead_link`, and grouped reports via `categorizeFindings` into **Website Bugs**, **Accessibility Issues**, and collapsed **Test & Agent Diagnostics**.

### Track 2: Multi-Key & Multi-Provider Parallelism (Completed `2026-12-09`)
- **Key Pool & Router (`src/llm/keypool.js`, `src/llm/router.js`, `src/llm/providers.js`, `config/llm.json`)**:
  - Prioritized `groq/openai/gpt-oss-120b` on `smart` tier with per-tier timeouts (`fast: 30s`, `smart: 35s`, `vision: 60s`), `parseRetryAfterMs`, compact planner payloads (`<= 8k` TPM friendly), and `400` `json_validate_failed` / `Failed to generate JSON` fallback without `response_format`.
- **Execution & Crawl Concurrency (`src/triage/triage.js`, `src/browser/`)**:
  - Parallelized failure reruns & triage (`concurrency = 3`), parallelized `checkDeadInternalLinks` (`linkConcurrency = 6`), and added crawl-level `scannedScriptUrls` + `checkedLinks` caches.

### Track 3: Database-Driven Simplification (Completed `2026-12-09`)
- **Schema & Query Efficiency (`db/migrations/002_track3_indexes_and_site_controls.sql`, `src/db/repo.js`, `src/spec/ingest.js`, `src/report/build.js`)**:
  - Added performance indexes on `specs`, `artifacts`, `test_results`, `runs`, `llm_calls`, partial `agent_events`, plus `controls` / `links` JSONB columns on `site_pages`, `listRecentEvents` (`LIMIT`), skipping empty `0`-req `specs` rows, and reusing preloaded `run` in `assembleReportData`.

---

## 3. Session Resume Prompt & Checklist (Tomorrow)

1. Verify repo & offline tests (Windows PowerShell 5.1 uses `;`, not `&&`):
   ```powershell
   git fetch origin; git checkout main; git pull --no-rebase origin main; git status
   $env:DATABASE_URL=' '; $env:LLM_MOCK='1'; npm test
   ```
   Confirm `25 passed (25)` test files, `100 passed (100)` tests. Never commit `.env`, `website reports/`, local `.gitignore` tweaks, `data/`, `reports/`, or `node_modules/`.
2. Check Infriqa live deployment & database:
   - Ensure `NODE_ENV`, `PORT`, `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER`/`PGPASSWORD` (or `DATABASE_URL`), LLM keys, `ACCESS_PASSCODE`, and `APP_SECRET` are set in Infriqa Secrets, then redeploy `main` (`npm run migrate && npm start`).
   - Optionally run live local UI (`npm start` -> `http://localhost:8080/`) or `npm run models:check` / `npm run migrate` against Neon before executing real-time website tests.
3. For each live test run tomorrow:
   - Run Phage against target website(s), inspect the new **Website Bugs / Accessibility Issues / Test & Agent Diagnostics** report layout (`phage-report-<id>.md`) + `GET /api/runs/<id>/diagnostics`, measure `planMs`, `llm_calls` errors/latency, and check mobile/desktop UI ergonomics (`web/`).
   - Pick ONE focused optimization or bugfix per branch (`fix/<name>` / `feat/<name>`), verify tests + live run, commit in micro-commits (`<= ~150` lines), update `docs/PROGRESS.md`, and merge `--no-ff` to `main`.
