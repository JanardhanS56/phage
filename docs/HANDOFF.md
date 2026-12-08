# Phage – Developer Handoff Guide & Open Issues (Post–Phase 14)

Current checkpoint on `main`: **`phase-14-done`** (Phases `0`–`14` + `3.5` complete, merged `--no-ff` to `main`, tagged, and pushed to `https://github.com/dkayush7373/phage.git`; `24` test files, `81` tests passing offline, `0` npm high-severity vulnerabilities, `0` non-test secrets in git history).

---

## 1. Environment & Baseline Check

1. Ensure you are on up-to-date `main`:
   ```powershell
   git checkout main
   git pull --no-rebase origin main
   git status
   git log --oneline -12
   git tag -l
   ```
2. Confirm `.env` exists in the repo root (do **not** read or print `.env` secrets; Neon Postgres URL and NVIDIA/OpenRouter/Groq keys are configured there). Never stage or commit `.env`, `data/`, `reports/`, or `node_modules/`.
3. Verify offline CI test mode (PowerShell 5.1 uses `;`, not `&&`):
   ```powershell
   $env:DATABASE_URL=' '; $env:LLM_MOCK='1'; npm test
   ```
   (bash/zsh: `DATABASE_URL=' ' LLM_MOCK=1 npm test`) — must show `24 passed (24)` test files, `81 passed (81)` tests.
4. For live DB / LLM checks (from a network whose DNS allows `*.neon.tech`):
   - `npm run migrate` (idempotent SQL migration check)
   - `npm run models:check` (checks `config/llm.json` model IDs against provider `/models`)
   - `npm run llm:ping` (single structured JSON test call)
   - `npm run export:dataset -- --out data/export-live`

---

## 2. Current State (Phases 0–14 Built & Verified)

| Phase | Tag | Implemented Modules |
|---|---|---|
| 0 Setup | `phase-0-done` | `src/config.js`, `src/logger.js` |
| 1 Database | `phase-1-done` | `db/migrations/001_init.sql`, `src/db/{pool,migrate,redact,repo}.js` |
| 2 Server & UI | `phase-2-done` | `src/server/{index,routes,sse,queue}.js`, `src/orchestrator/{events,states,run}.js`, `web/` |
| 3 Security & CI | `phase-3-done` | `src/security/{ssrf,ratelimit,passcode}.js`, `Dockerfile`, `.github/workflows/ci.yml` |
| 3.5 Hardening | `phase-3.5-done` | Startup stale-run recovery, Chromium container flags, UI lock button |
| 4 LLM Router | `phase-4-done` | `src/llm/{providers,keypool,json,cache,budget,skills,router}.js`, `scripts/{models-check,llm-ping}.js`, `tests/fixtures/llm/*.json` |
| 5 Browser | `phase-5-done` | `src/browser/{session,snapshot,actions,vault,guards,secret-scan,detectors}.js` |
| 6 Spec Ingestion | `phase-6-done` | `src/spec/{ingest,normalize}.js`, `src/spec/parsers/{gherkin,user-stories,markdown,text}.js`, wired into `POST /api/runs` |
| 7 Explorer & Auth | `phase-7-done` | `src/orchestrator/ask.js`, `src/explorer/{crawl,login-detect,auth,sitemap}.js` |
| 8 Planner | `phase-8-done` | `src/planner/{schema,postprocess,plan}.js`, `prompts/planner.md` |
| 9 Executor & Replay | `phase-9-done` | `src/executor/{locate,heal,operator,run-test}.js`, replay via `POST /api/runs { replay_of }` |
| 10 Triage & Report | `phase-10-done` | `src/triage/triage.js`, `src/report/{build.js,templates/{markdown,html}.js}`, `web/report.html`, `PATCH /api/findings/:id` |
| 11 Operate | `phase-11-done` | `src/ops/{metrics,diagnostics}.js`, `web/ops.html`, `/metrics`, `/api/ops/summary`, `/api/runs/:id/diagnostics`, `docs/OPERATIONS_EVIDENCE.md` |
| 12 Eval & Evidence | `phase-12-done` | `benchmarks/{satvam,train-resque}.json`, `src/eval/{metrics,evaluate,aggregate}.js`, ablation flags, Section 1 metrics in `docs/OPERATIONS_EVIDENCE.md` |
| 13 Formats & Export | `phase-13-done` | `src/spec/parsers/{pdf,docx,openapi,spreadsheet,image}.js`, `prompts/vision_spec.md`, `src/export/dataset.js`, `tests/{spec-extra,export}.test.js` |
| 14 Polish & Submission | `phase-14-done` | `docs/{ARCHITECTURE,OVERVIEW,VIDEO_SCRIPT}.md`, `docs/diagrams/*`, `docs/screenshots/*`, `README.md`, `LICENSE`, `src/orchestrator/errors.js`, `tests/error-polish.test.js` |

---

## 3. Open Issues & Gaps (GitHub-Issue-Ready Backlog)

Fix these one by one on dedicated branches (`fix/<issue-short-name>` or `feat/<issue-short-name>`) off `main`:

### Issue 1: Live Infriqa Managed Deployment & Production Smoke Verification (In Progress on `https://phage-dev.infriqa.ai/`)
- **Context:** `Dockerfile` (`mcr.microsoft.com/playwright:v1.65.2-noble`), `.dockerignore`, `/healthz`, `ACCESS_PASSCODE`, `rateLimitRuns`, and `ssrf.js` are built and CI-tested (`docker build -t phage:ci .`). The app is now deployed on Infriqa Managed hosting at `https://phage-dev.infriqa.ai/` and completed run `775f3317-110e-4931-9708-af7862580407` on `https://satvam.vercel.app`.
- **Gap:** Infriqa Managed environment/secrets (`NODE_ENV`, `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER`/`PGPASSWORD` vs `DATABASE_URL`, `NVIDIA_API_KEYS`/`OPENROUTER_API_KEYS`/`GROQ_API_KEYS`, `ACCESS_PASSCODE`, `APP_SECRET`, `ALLOW_PRIVATE_TARGETS=0`, `ARTIFACTS_DIR` volume) and production smoke checks (`/healthz`, `401` passcode gate, long-lived SSE) still need full verification and `PG*` fallback support in `src/db/pool.js` (see `docs/DEBUG_OPTIMIZATION.md` Section 1).
- **Acceptance Criteria:**
  - Verify Infriqa custom env vars (`NVIDIA_API_KEYS`, `OPENROUTER_API_KEYS`, `GROQ_API_KEYS`, `ACCESS_PASSCODE`, `APP_SECRET`, `ALLOW_PRIVATE_TARGETS=0`, `ARTIFACTS_DIR`) and `PG*` fallback in `src/db/pool.js`.
  - Verify `https://phage-dev.infriqa.ai/`: `/healthz` returns `200`, unauthenticated `/api/runs` returns `401`, `/login.html` unlocks, long-lived SSE `/api/runs/:id/events` does not drop prematurely behind the host proxy, and a real Chromium QA run completes cleanly.
  - Record live URL, Docker/Infriqa notes, and rollback steps in `docs/OPERATIONS_EVIDENCE.md` Section 5 and tick the live-URL item in `docs/CHALLENGE.md`.

### Issue 2: Live Neon Postgres `npm run export:dataset` Verification (Resolved 2026-12-08)
- **Context:** `src/export/dataset.js` (`exportDataset`) passes all offline unit/integration checks (`tests/export.test.js`) for `consent_training = true` gating, host-level `train`/`val` splits, `DATASET_CARD.md`, and second-pass PII/secret scrubbing.
- **Resolution:** Verified `npm run migrate` and `npm run export:dataset -- --out data/export-live` directly against Neon Postgres after running consented live run `bac2b65a-1dac-42d5-b582-1e9c26bf1936` (`https://satvam.vercel.app/`, `consent_training = true`). Exported `1` consented run (`28` trajectories, `1` planner, `6` triage, `0` healer) while excluding `14` non-consented runs; verified `0` non-consented run IDs, `0` `example.com` URLs, and `0` secret leaks across all `13` output files, and recorded results in `docs/PROGRESS.md`.
- **Acceptance Criteria:**
  - [x] Run `npm run migrate` and `npm run export:dataset -- --out data/export-live` against Neon Postgres.
  - [x] Confirm >=1 consented and >=1 non-consented run exist in Neon, verify non-consented run IDs/URLs and secret values never appear in `data/export-live/*.jsonl` or `DATASET_CARD.md`, and update `docs/PROGRESS.md`.

### Issue 3: Live Multimodal `vision_judge` & OpenRouter End-to-End Verification (Resolved 2026-12-08)
- **Context:** `src/spec/parsers/image.js` routes image mockups through `complete({ role: 'vision_judge', images: [...] })` in `src/llm/router.js` and passes under `LLM_MOCK=1` and a mocked `clientFactory` (`tests/spec-extra.test.js`). `npm run models:check` previously verified NVIDIA, OpenRouter, and Groq model listings.
- **Resolution:** Verified live `LLM_MOCK=0` OpenRouter chat (`nvidia/nemotron-3.5-lightning:free`, `2,782 ms`), NVIDIA `vision_judge` (`nvidia/nemotron-3.5-super-vl-120b-a12b` on `docs/screenshots/new-run.png`, `12` requirements), and uncached OpenRouter `vision_judge` (`nvidia/nemotron-3.5-super-vl:free` on `docs/screenshots/ops.png`, `17,700 ms`, `21` requirements). Both vision endpoints accepted `response_format: { type: 'json_object' }` cleanly; forwarded `options.skipCache` in `src/spec/parsers/image.js` and recorded evidence in `docs/OPERATIONS_EVIDENCE.md`.
- **Acceptance Criteria:**
  - [x] Smoke-test `parseImageMockup` with a real UI mockup screenshot against live `vision` tier (`LLM_MOCK=0`) and verify JSON-mode compatibility (`response_format` vs prompt-only JSON on vision endpoints).
  - [x] Smoke-test an `openrouter` chat candidate live and record results in `docs/OPERATIONS_EVIDENCE.md`.

### Issue 4: `train-resque` Benchmark, Authenticated Site & Human-Labelled Precision Evaluation (Resolved 2026-12-08)
- **Context:** `benchmarks/satvam.json` has measured `baseline`, `optimised`, `replay-opt`, and `LLM_FAULT_RATE=0.3` runs recorded in `docs/OPERATIONS_EVIDENCE.md`.
- **Resolution:** Wired CLI `ask_user` prompting + `--skip-auth` into `src/eval/evaluate.js` (`submitUserAnswer` skip support in `src/orchestrator/ask.js`), fixed `(experiment, benchmark)` grouping and live `findings.human_label` precision refresh in `src/eval/aggregate.js`, ran `npm run eval -- --bench train-resque --repeat 1 --experiment optimised` (`38c2db4e-6ae7-44b8-96de-63b4a5fadcf1`), labelled `satvam` + `train-resque` findings via `web/report.html` (`PATCH /api/findings/:id`), re-ran `node src/eval/aggregate.js` (`86%` precision on `satvam`, `93%` precision on `train-resque`), updated `benchmarks/train-resque.json` (`roles: ["user"]`, `knownIssues`), `docs/OPERATIONS_EVIDENCE.md`, and `docs/RESEARCH_LOG.md`.
- **Acceptance Criteria:**
  - [x] Run `npm run eval -- --bench train-resque --repeat 1 --experiment optimised`, label findings in `web/report.html` (`true_bug` / `false_positive` / `bad_test`), re-run `node src/eval/aggregate.js`, and update `docs/OPERATIONS_EVIDENCE.md` and `docs/RESEARCH_LOG.md`.
  - [x] Verify `ask_user` / memory-vault credential handling in `evaluateBenchmark` (`tests/eval.test.js`) and `train-resque` `/simulation` login-wall detection.

### Issue 5: Bounded Auto-Wait-and-Retry for `ALL_PROVIDERS_RATE_LIMITED` & Reload Persistence (Resolved 2026-12-08)
- **Context:** `src/llm/router.js` detects when all provider keys are cooling down, emits `status: { state: 'RATE_LIMITED', retryAfterMs }`, and throws `ALL_PROVIDERS_RATE_LIMITED`; `web/js/run.js` displays the waiting banner on live SSE.
- **Resolution:** Added `RATE_LIMIT_MAX_WAIT_MS` (`65000` default in `src/config.js`, wired into `executeRun` in `src/orchestrator/run.js`) and abortable `waitOnRateLimitMs` / `signal` auto-wait-and-retry in `src/llm/router.js` (`complete()`, default `0` for direct/test calls). Added `rateLimit` live-overlay inference from `agent_events` in `GET /api/runs/:id` (`src/server/routes.js`) and reload banner hydration + status clearing in `web/js/run.js`, with unit + API + SSE tests in `tests/error-polish.test.js` and `tests/config.test.js`.
- **Acceptance Criteria:**
  - [x] Add opt-in `waitOnRateLimitMs` / `RATE_LIMIT_MAX_WAIT_MS` in `src/llm/router.js` (default `0` in tests, bounded in live runs, abortable via `signal`), plus `web/js/run.js` hydration check on the latest `agent_events` item when loading a running/waiting run.
  - [x] Add unit + SSE tests in `tests/error-polish.test.js`.

### Issue 6: Real Postgres Service Container in GitHub Actions CI (`TEST_DATABASE_URL`)
- **Context:** Offline CI (`DATABASE_URL=' ' LLM_MOCK=1 npm test`) mocks `pg` pools in `tests/db.test.js`, `tests/export.test.js`, and `tests/ops.test.js`.
- **Gap:** `.github/workflows/ci.yml` does not run a Postgres service container, so real SQL syntax, constraints, foreign keys, and migrations (`db/migrations/001_init.sql`, `src/db/repo.js`, `src/export/dataset.js`, `src/ops/metrics.js`) are not exercised against live Postgres in CI.
- **Acceptance Criteria:**
  - Add a `postgres:16` service job (or step) in `.github/workflows/ci.yml` setting `TEST_DATABASE_URL` and running `npm run migrate` + DB/export integration tests against real Postgres.

### Issue 7: Chromium E2E Coverage for Phase 14 UI Banners & Walkthrough Video Recording
- **Context:** `tests/error-polish.test.js` covers `GET /api/system/status`, `classifyNavigationError`, `detectBotBlockSignals`, and `RATE_LIMITED` events; `docs/VIDEO_SCRIPT.md` is written.
- **Gap:** No Playwright browser test verifies `#system-banner` rendering in `web/index.html` when keys are missing or the `RATE_LIMITED` waiting UI state in `web/run.html`; the 4-minute Unstop walkthrough video still needs to be recorded and uploaded.
- **Acceptance Criteria:**
  - Extend `tests/error-polish.test.js` (or `tests/e2e-phase2.test.js`) with Playwright assertions for `#system-banner` on `/` and `RATE_LIMITED` waiting UI on `/run.html`.
  - Record and upload the walkthrough video per `docs/VIDEO_SCRIPT.md` and tick the final item in `docs/CHALLENGE.md`.

### Issue 8: Optional QLoRA Fine-Tuning Validation on Exported Datasets
- **Context:** `npm run export:dataset` produces site-split `triage.jsonl`, `healer.jsonl`, `planner.jsonl`, and `trajectories.jsonl` plus `DATASET_CARD.md`.
- **Gap:** No Kaggle/Colab T4 QLoRA fine-tune has been run yet on accumulated consented runs to compare a fine-tuned small open model (`fast` tier in `config/llm.json`) against the current baseline in `docs/RESEARCH_LOG.md`.
- **Acceptance Criteria:**
  - Once sufficient labelled findings / healed steps exist, train a QLoRA triage or healer adapter, serve via OpenAI-compatible endpoint in `config/llm.json`, run `npm run eval`, and record the comparison in `docs/RESEARCH_LOG.md`.

---

## 4. Master Kickstart Prompt for Debugging & Optimization Phase

Paste this prompt into a fresh chat in `d:\phage`:

```text
You are taking over as lead developer of "Phage" (an AI QA engineer) entering the Debugging & Optimization phase. Phases 0–14 (plus 3.5) and Issues 2 & 4 are complete on `main`, and the app is live on Infriqa Managed hosting at `https://phage-dev.infriqa.ai/` (first live report `775f3317-110e-4931-9708-af7862580407` on `https://satvam.vercel.app` completed).

1. Focused context load (read these before editing):
   - `AGENTS.md`
   - `docs/CODEBASE_MAP.md` (complete module, route, symbol, and pipeline map)
   - `docs/DEBUG_OPTIMIZATION.md` (Infriqa env setup, observed live report bugs A–D, and optimization targets)
   - `docs/HANDOFF.md` (remaining open issues: #1, #3, #5–#8)
   - `docs/PROGRESS.md` and `docs/OPERATIONS_EVIDENCE.md`
   - Never read or print `.env` secrets.

2. Baseline verification (Windows PowerShell 5.1 uses `;`, not `&&`):
   - `git fetch origin; git status; git checkout -b <fix-or-feat-branch> origin/main` (check `git log --oneline -8 origin/main`)
   - Offline CI baseline: `$env:DATABASE_URL=' '; $env:LLM_MOCK='1'; npm test`
     Confirm `24 passed (24)` test files and `82 passed (82)` tests.

3. Strict rules:
   - Follow `AGENTS.md`: never commit `.env`, `data/`, `reports/`, or `node_modules/`; never execute LLM-generated code; route all LLM calls through `src/llm/router.js`; pass all DB/log writes through `redact()`; never change `db/migrations/001_init.sql` (add numbered `002_*.sql` migrations if needed), `src/browser/actions.js`, or `web/styles/tokens.css` without asking first.
   - Work on ONE focused bug, optimization, or issue at a time on a dedicated branch (`fix/<short-name>` or `feat/<short-name>`) off `origin/main` using Conventional Commits micro-commits (`<= ~150` lines), pushing every 1–3 commits and opening/updating a PR cleanly.

4. Current debugging & optimization priorities (details in `docs/DEBUG_OPTIMIZATION.md`):
   - Infriqa production config & `PG*` fallback (`src/db/pool.js` `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER`/`PGPASSWORD`, `ACCESS_PASSCODE`, `ARTIFACTS_DIR`, SSE + `/healthz` checks on `https://phage-dev.infriqa.ai/`).
   - Fix Bug A: Eliminate false `bad_test` failures caused by `<title>` assertions checked against body text (`prompts/planner.md`, `skills/assertion-writing.md`, or confirm before changing `src/browser/actions.js`).
   - Fix Bug B & C: Deduplicate/group repeated passive findings across pages/runs and duplicate failure screenshot entries from triage reruns (`src/triage/triage.js`, `src/executor/run-test.js`, `src/report/build.js`).
   - Remaining backlog: Issue 3 (live `vision_judge` + OpenRouter), Issue 5 (auto-wait on `ALL_PROVIDERS_RATE_LIMITED` + UI hydration), Issue 6 (CI `postgres:16`), Issue 7 (UI banner E2E + `docs/VIDEO_SCRIPT.md` video), Issue 8 (optional QLoRA).

Wait for me to tell you which bug, optimization, or issue to start with before making edits.
```
