# Phage – Improvements Phase Guide

All initial build phases (`0`–`14` + `3.5`), Backlog Issues (`2`, `3`, `4`, `5`, and Issue `1` code/smoke), and Debugging & Optimization Bugs (`A`–`E`) are complete on `main` (`24` test files / `87` tests passing offline via `$env:DATABASE_URL=' '; $env:LLM_MOCK='1'; npm test`).

The project is now entering the **Improvements Phase**: analyzing real `.md` QA reports from small-to-medium websites, simplifying agent architecture, utilizing multiple LLM API keys to speed up runs, and leveraging Postgres to simplify overcomplicated runtime state.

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

### Track 1: Agent Architecture Simplification & Accuracy
- **Explorer (`src/explorer/`)**: `crawlSite` (`crawl.js`), `authenticateRole` (`auth.js`), `buildSiteMap` (`sitemap.js`), `detectLoginWall` (`login-detect.js`). Look at crawl speed, SPA route discovery, form/control extraction, and compact site-map signal quality.
- **Planner (`src/planner/`)**: `prompts/planner.md` (v4), `skills/*.md`, `generatePlan` (`plan.js`), `postprocess.js` (`sanitizeTitleTextAssertions`, `dedupeTests`, `capTestsByLimit`). Evaluate requirement quality in `exploratory_nospec` mode and valid test rate.
- **Executor & Triage (`src/executor/`, `src/triage/`)**: `runTestSuite` (`run-test.js`), `locateElement` (`locate.js`), `healLocator` (`heal.js`), `runOperator` (`operator.js`), `triageFailures` (`triage.js`). Evaluate unnecessary locator timeouts, healer/operator token burn, and flaky rerun overhead.

### Track 2: Multi-Key & Multi-Provider Parallelism (Faster Runs)
- **Key Pool & Router (`src/llm/keypool.js`, `src/llm/router.js`, `config/llm.json`)**:
  - Support comma-separated multi-key pools (`NVIDIA_API_KEYS`, `OPENROUTER_API_KEYS`, `GROQ_API_KEYS`) with per-key RPM token buckets and round-robin selection.
  - Inspect `llm_calls` latency and failure rates per `(provider, model, key_alias)` via `/api/ops/summary` or diagnostics to reorder/tune `config/llm.json` tiers (`fast`, `smart`, `vision`) and timeouts.
- **Execution & Crawl Concurrency (`src/executor/run-test.js`, `src/server/queue.js`, `src/config.js`)**:
  - `runTestSuite` currently runs with bounded concurrency (`2`) and `ACTION_DELAY_MS=300` (`src/browser/guards.js`), while `crawlSite` visits pages sequentially with `axe-core`, `checkDeadInternalLinks`, and `scanPageSecrets` per page.
  - Evaluate safe parallelism (e.g., concurrent independent tests, non-blocking passive checks, shared JS bundle scan caching across pages in a crawl, faster `fast`-tier calls using multiple keys concurrently).

### Track 3: Database-Driven Simplification
- **Shared DB / Cache Opportunities (`src/db/repo.js`, `src/llm/cache.js`, `db/migrations/`)**:
  - Review where in-memory maps/state (`artifacts` on ephemeral disk, per-run JS bundle scans, duplicate `listEvents` scans, `run_id` diagnostics/report queries) can be simplified or persisted cleanly in Postgres.
  - Add `db/migrations/002_*.sql` (never edit `001_init.sql`) only if new tables/columns/indexes measurably simplify the architecture (e.g. storing report JSON/screenshots metadata, site-level knowledge/crawl cache, or normalized finding metadata).

---

## 3. Master Kickstart Prompt for the Improvements Phase

Paste this prompt into a fresh chat in `d:\phage` (followed by your `.md` reports):

```text
You are taking over as lead developer of "Phage" (an AI QA engineer) entering the **Improvements Phase**. Phases 0–14 (plus 3.5), Backlog Issues 2/3/4/5 (+ Issue 1 code/smoke), and Debugging Bugs A–E are complete on `main`.

1. Focused context load (read these before proposing or editing):
   - `AGENTS.md` and `.agents/skills/phage-verify-and-triage/SKILL.md`
   - `docs/CODEBASE_MAP.md`
   - `docs/IMPROVEMENTS_PHASE.md`
   - `docs/HANDOFF.md` and `docs/PROGRESS.md`
   - Never read or print `.env` secrets.

2. Baseline verification (Windows PowerShell 5.1 uses `;`, not `&&`):
   - `git fetch origin; git status; git checkout -b <feat-or-fix-branch> origin/main`
   - Offline CI baseline: `$env:DATABASE_URL=' '; $env:LLM_MOCK='1'; npm test`
     Confirm `24 passed (24)` test files and `87 passed (87)` tests.

3. Strict rules:
   - Follow `AGENTS.md`: never commit `.env`, `data/`, `reports/`, or `node_modules/`; never execute LLM-generated code; route all LLM calls through `src/llm/router.js`; pass all DB/log writes through `redact()`; never edit `db/migrations/001_init.sql` (add numbered `002_*.sql` migrations if needed), `src/browser/actions.js`, or `web/styles/tokens.css` without asking first.
   - Work on ONE focused improvement at a time on a dedicated branch off `origin/main` using Conventional Commits micro-commits (`<= ~150` lines), verify offline tests + live behavior before committing, and push a branch/PR as requested.

4. Improvements Phase goals (details in `docs/IMPROVEMENTS_PHASE.md`):
   - I will paste downloaded Markdown QA reports (`phage-report-*.md`) from testing small-to-medium websites (if needed, reconstruct full diagnostics from Postgres / `GET /api/runs/:id/diagnostics` using the Run ID in the report).
   - Diagnose report weaknesses and propose concrete improvements across three tracks:
     1. Simplifying and improving the core agent architecture (Explorer, Planner, Executor, Triage).
     2. Better multi-key / multi-provider API usage and safe parallelism to make runs substantially faster.
     3. Using Postgres cleanly to simplify complicated runtime state, caching, or duplicate work.

Wait for me to paste the website QA report(s) and confirm which improvement to tackle first before editing any files.
```
