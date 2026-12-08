# Phage – Debugging & Optimization Phase Guide

Phases `0`–`14` (plus `3.5`) and backlog Issues `2` & `4` are complete (`origin/main` at `3956bfd`, `24` test files / `82` tests passing offline). Phage is live on Infriqa Managed hosting at `https://phage-dev.infriqa.ai/` and has produced live reports (e.g. run `775f3317-110e-4931-9708-af7862580407` on `https://satvam.vercel.app`).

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

### Bug A – `bad_test` False Failures on `<title>` Assertions (from Infriqa Run `775f3317`)
- **Symptom**: On `https://satvam.vercel.app`, `T1`/`T2`/`T3` failed with `Text assertion failed: expected contains "Satvam — From India's Roots to Your Roots", got "SATVAM Shop Products ..."` (body text instead of `<title>`), producing 3 `bad_test` findings (`R1`, `R5`, `R6` marked `covered_fail`).
- **Root Cause**:
  - `src/browser/actions.js` `assert` schema supports `kind: visible | not_visible | text | url | count` (`text` checks visible body/locator text, not `document.title`).
  - `prompts/planner.md` + `skills/assertion-writing.md` let `planner` infer `"displays the title ..."` requirements and emit `assert{kind: "text"}` for `<title>` strings.
- **Fix Options**:
  1. Prompt/skill fix (`prompts/planner.md`, `skills/assertion-writing.md`, `src/planner/plan.js`): instruct planner never to assert `<title>` via `assert{kind: "text"}`; assert visible `heading`/landmark text or `url` instead.
  2. Executor enhancement (requires user confirmation per `AGENTS.md` since `src/browser/actions.js` is protected): add `kind: "title"` to `ActionSchema` (`assert`) and `executeAction`.

### Bug B – Duplicate Passive Findings Across Pages & Test Reruns
- **Symptom**:
  - Infriqa run `775f3317` reported `Exposed Groq API key (gsk_***6r)` 3 times (`/`, `/shop`, `/products`) and `Accessibility color contrast` 2 times.
  - `train-resque` run `38c2db4e` reported `242` passive findings across `7` pages / `13` tests (the same console/fetch/503/404 errors repeated per test execution).
- **Root Cause**:
  - `dedupeFindings` in `src/triage/triage.js` deduplicates by `pageUrl` (`${kind}|${detector}|${title}|${pageUrl}`), and `runTestSuite` / `crawlSite` attach passive detectors per test execution without grouping identical site-wide asset/JS-bundle leaks or normalizing URL query strings.
- **Fix Target**: `src/triage/triage.js` & `src/report/build.js` — aggregate/group identical passive findings (especially `secret_leak` on the same JS asset URL and identical `http_5xx`/`request_failed`/`console_error`), preserving affected page URLs/occurrences in `explanation` or metadata so reports stay crisp.

### Bug C – Duplicate Evidence Screenshot Entries in Reports
- **Symptom**: Run `775f3317` `Evidence Screenshots` listed `fail-T1-step-1.png` 3×, `fail-T2-step-1.png` 3×, and `fail-T3-step-1.png` 2×.
- **Root Cause**: Triage flaky reruns (`triageFailures` calling `runTestCase` up to 2× in `src/triage/triage.js`) create multiple `artifacts` rows with the same `fail-<localId>-step-<n>.png` relative path (overwriting the file on disk and duplicating the path in `buildReports`).
- **Fix Target**: `src/executor/run-test.js` (include `attempt` or unique suffix in failure screenshot filename, or skip duplicate artifact insert) and `src/report/build.js` (deduplicate screenshot artifacts in `Evidence Screenshots`).

### Bug D – `PGHOST`/`PGUSER`/`PGDATABASE`/`PGPASSWORD`/`PGPORT` Fallback in `src/db/pool.js`
- **Symptom**: Infriqa's Secrets UI explicitly sets `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD`, while `src/db/pool.js` (`getDatabaseUrl`) currently only reads `TEST_DATABASE_URL` and `DATABASE_URL`.
- **Fix Target**: `src/db/pool.js` + `src/config.js` (fallback builder when `DATABASE_URL` is empty and `PGHOST`/`PGUSER`/`PGDATABASE` are present, tested in `tests/db.test.js`).

### Bug E – Playwright Chromium Test Timeouts Under Windows CPU Load
- **Symptom**: Under Windows CPU load or parallel Vitest workers, individual Playwright launches take ~15–20s, causing `tests/browser.test.js` (default 5s timeout) and multi-launch suites (`tests/ops.test.js`, `tests/e2e-phase2.test.js`, `tests/explorer.test.js`, `tests/triage-report.test.js`) to hit `TestTimeoutError`.
- **Fix Target**: Reuse a single `browser` instance across tests in `tests/browser.test.js` / `tests/ops.test.js` where safe, or set explicit per-test timeouts / `vitest.config.js` worker caps for Playwright-heavy files.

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
