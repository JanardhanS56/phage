# Phage – Debugging & Optimization Phase Guide

Phases `0`–`14` (plus `3.5`), Backlog Issues `2`, `3`, `4`, `5` (plus Issue `1` code/smoke), and Debugging Bugs `A`–`E` are complete on `main` (`24` test files / `87` tests passing offline). See `docs/IMPROVEMENTS_PHASE.md` for the next phase.

We are now in the **Debugging & Optimization Phase**: hardening production config, eliminating false `bad_test` / noisy duplicate findings, improving runtime latency/resilience, and finishing remaining submission checks.

---

## 1. Infriqa Managed Deployment & Environment Checklist

Infriqa's **Secrets & environment** panel provides built-in `NODE_ENV` + managed PostgreSQL variables (`PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD`, or managed PostgreSQL Connection URI) and an optional `OPENAI_API_KEY` field, plus `+ Add custom variable`.

### Required Custom Variables on Infriqa
Set these via `+ Add custom variable` (do **not** commit values to git):
- **Database**: `DATABASE_URL` (Neon or Infriqa PostgreSQL URI with SSL), *or* update `src/db/pool.js` (`getDatabaseUrl`) to assemble a Postgres URL automatically from `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER`/`PGPASSWORD` when `DATABASE_URL` is unset.
- **LLM Keys**: `NVIDIA_API_KEYS`, `OPENROUTER_API_KEYS`, `GROQ_API_KEYS` (comma-separated).
- **Security**: `ACCESS_PASSCODE` (non-empty in production!), `APP_SECRET` (long random HMAC secret), `ALLOW_PRIVATE_TARGETS=0`, `RATE_LIMIT_RUNS_PER_HOUR=10`.
- **Container / Persistence**: `NODE_ENV=production`, `MAX_CONCURRENT_RUNS=1`, `ARTIFACTS_DIR=/app/data/artifacts` (backed by a persistent volume if Infriqa supports volumes).

### Production Smoke Checks (`https://phage-dev.infriqa.ai/`)
- `GET /healthz` returns `200` even when `ACCESS_PASSCODE` is set.
- Unauthenticated `GET /api/runs` returns `401` and browser `/` redirects to `/login.html`.
- `/api/runs/:id/events` SSE stream stays open past 60s behind Infriqa's reverse proxy without dropping.
- Record verified live URL, Docker/Infriqa notes, and rollback steps in `docs/OPERATIONS_EVIDENCE.md` Section 5 and tick the live-URL checkbox in `docs/CHALLENGE.md`.

---

## 2. Priority Debugging & Optimization Targets (Observed Evidence)

### Bug A – `bad_test` False Failures on `<title>` Assertions (Resolved 2026-12-08, PR #12)
- **Fix Applied**: Updated `prompts/planner.md` (v4), `skills/assertion-writing.md` (v2), and `INFER_PROMPT` (`src/planner/plan.js`); added `sanitizeTitleTextAssertions` (`src/planner/postprocess.js`) and tests (`tests/planner.test.js`); verified live on `https://satvam.vercel.app` (`0` `<title>` assertions, `1/1` passed).

### Bug B – Duplicate Passive Findings Across Pages & Test Reruns (Resolved 2026-12-08, PR #13)
- **Fix Applied**: Updated `dedupeFindings` (`src/triage/triage.js`) for site-wide passive grouping + query normalization, added `attached.reset()` per page in `crawlSite` (`src/explorer/crawl.js`), wired `dedupeFindings` into `assembleReportData` (`src/report/build.js`), and added tests (`tests/triage-report.test.js`). Live crawls collapsed `satvam` (`3` pages) to `2` findings and `train-resque` (`7` pages) to `12` findings (down from `242`).

### Bug C – Duplicate Evidence Screenshot Entries in Reports (Resolved 2026-12-08, PR #14)
- **Fix Applied**: Passed `attempt` into `captureFailureEvidence` (`src/executor/run-test.js`) for `fail-<id>-step-<n>-attempt-<k>.png` filenames, added `dedupeScreenshots` and `dedupeReportArtifacts` in `src/report/build.js`, and added regression tests in `tests/executor.test.js` and `tests/triage-report.test.js`.

### Bug D – `PGHOST`/`PGUSER`/`PGDATABASE`/`PGPASSWORD`/`PGPORT` Fallback in `src/db/pool.js` (Resolved 2026-12-08, Issue 1)
- **Fix Applied**: Added `buildDatabaseUrlFromPgEnv` in `src/config.js` and `PG*` fallback in `src/db/pool.js`, tested in `tests/config.test.js` and `tests/db.test.js`.

### Bug E – Playwright Chromium Test Timeouts Under Windows CPU Load (Resolved 2026-12-08, PR #15)
- **Fix Applied**: Added `vitest.config.js` (`testTimeout: 45_000`, `hookTimeout: 30_000`, `maxWorkers: 2`) and updated Playwright test/hook timeouts and replay polling caps across `tests/*.test.js`; `$env:DATABASE_URL=' '; $env:LLM_MOCK='1'; npm test` passes `24/24` files (`87/87` tests).

### Remaining Open Backlog (from `docs/HANDOFF.md`)
- **Issue 3**: Live `vision_judge` (`parseImageMockup`) + `openrouter` chat completion smoke test (`docs/OPERATIONS_EVIDENCE.md`).
- **Issue 5**: Bounded auto-wait-and-retry for `ALL_PROVIDERS_RATE_LIMITED` in `src/llm/router.js` + reload banner hydration in `web/js/run.js`.
- **Issue 6**: Add `postgres:16` service container (`TEST_DATABASE_URL`) to `.github/workflows/ci.yml`.
- **Issue 7**: Playwright E2E coverage for `#system-banner` (`/`) and `RATE_LIMITED` (`/run.html`), plus recording `docs/VIDEO_SCRIPT.md` walkthrough video and ticking `docs/CHALLENGE.md`.
- **Issue 8**: Optional QLoRA fine-tuning validation on `data/export-live`.

---

## 3. Verification & Strict Rules

- **Offline CI suite**: `$env:DATABASE_URL=' '; $env:LLM_MOCK='1'; npm test` (`24` files, `82` tests).
- **Live DB / LLM checks**: `npm run migrate`, `npm run models:check`, `npm run llm:ping`, `node src/eval/aggregate.js`.
- **Protected files (ask user before changing)**: `db/migrations/001_init.sql` (add `002_*.sql` instead), `src/browser/actions.js`, `web/styles/tokens.css`.
- **Security**: Never read/print/commit `.env`, `data/`, `reports/`, or `node_modules/`. Always route LLM calls via `src/llm/router.js` and DB/log writes via `redact()`.
- **Git**: One issue/fix per branch (`fix/<short-name>` or `feat/<short-name>`) off up-to-date `main`, Conventional Commits micro-commits (`<= ~150` lines), verify `npm test` before committing, push every 1–3 commits.
