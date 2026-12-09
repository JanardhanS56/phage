# Phage – Developer Handoff Guide & Open Issues

Current checkpoint on `main`: **`70b2bb4`** (Phases `0`–`14` + `3.5`, Backlog Issues `2`–`5`, Debugging Bugs `A`–`E`, **Improvements Tracks 1–3**, **Report Clarity & Noise Suppression**, and **Frontend Design System & UX Polish** merged `--no-ff` to `main` and pushed to `https://github.com/JanardhanS56/phage.git`; **`25` test files, `100` tests passing offline**).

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
   (bash/zsh: `DATABASE_URL=' ' LLM_MOCK=1 npm test`) — must show `25 passed (25)` test files, `100 passed (100)` tests.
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

### Issue 1: Live Infriqa Managed Deployment & Production Smoke Verification (Redeploy + Secrets Action Pending on `https://phage-dev.infriqa.ai/`)
- **Context:** `Dockerfile` (`mcr.microsoft.com/playwright:v1.65.2-noble`), `.dockerignore`, `/healthz`, `ACCESS_PASSCODE`, `rateLimitRuns`, and `ssrf.js` are built and deployed on `https://phage-dev.infriqa.ai/`.
- **Resolved Code & Smoke:** Added `PG*` fallback in `src/config.js` + `src/db/pool.js` (`1f52ca4`); verified `/healthz` (`200`), `/api/system/status` (`nvidia`/`openrouter`/`groq`), `/metrics`, `/api/runs/:id/report?format=json`, and 65s SSE persistence (`4` heartbeats); recorded notes & rollback steps in `docs/OPERATIONS_EVIDENCE.md`.
- **Remaining Gap:**
  1. Fill Infriqa's required Secrets (`NODE_ENV=production`, `PORT=8080`, and `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER`/`PGPASSWORD` + `NVIDIA_API_KEYS`/`OPENROUTER_API_KEYS`/`GROQ_API_KEYS`), set `ACCESS_PASSCODE` + `APP_SECRET`, and redeploy latest `main` (`70b2bb4`+) so live runs include Tracks 1–3 (`002_track3_indexes_and_site_controls.sql`), Report Clarity, and the Frontend Design System/UX updates.
  2. Re-verify `/healthz`, `401` `/api/runs` + `/login.html` redirect, run a fresh live QA test on a real website, and tick the live-URL item in `docs/CHALLENGE.md`.
- **Acceptance Criteria:**
  - [x] Implement `PG*` fallback in `src/db/pool.js` + `src/config.js` and verify `/healthz`, LLM keys, `/metrics`, and >60s SSE on `https://phage-dev.infriqa.ai/`.
  - [ ] Enable `ACCESS_PASSCODE` + `APP_SECRET` in Infriqa Secrets, redeploy `main`, re-verify `401` `/api/runs` & `/login.html` redirect, and tick the live-URL item in `docs/CHALLENGE.md`.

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

### Issue 7: `RATE_LIMITED` UI E2E Assertion & Walkthrough Video Recording
- **Context:** `tests/frontend-ux.test.js` now verifies `#system-banner` on `/` (when keys are missing), mobile/desktop responsive layout, `@axe-core/playwright`, inline URL validation, file summaries, History filters, and `Escape` modal dismiss. `tests/error-polish.test.js` covers `GET /api/system/status`, `classifyNavigationError`, `detectBotBlockSignals`, and `RATE_LIMITED` API/SSE state; `docs/VIDEO_SCRIPT.md` is written.
- **Gap:** No Playwright browser test renders a `RATE_LIMITED` SSE/hydrated waiting banner in `web/run.html`; the 4-minute Unstop walkthrough video still needs to be recorded and uploaded.
- **Acceptance Criteria:**
  - Extend `tests/frontend-ux.test.js` (or `tests/error-polish.test.js`) with a Playwright assertion for the `RATE_LIMITED` waiting banner in `web/run.html`.
  - Record and upload the walkthrough video per `docs/VIDEO_SCRIPT.md` and tick the final item in `docs/CHALLENGE.md`.

### Issue 8: Optional QLoRA Fine-Tuning Validation on Exported Datasets
- **Context:** `npm run export:dataset` produces site-split `triage.jsonl`, `healer.jsonl`, `planner.jsonl`, and `trajectories.jsonl` plus `DATASET_CARD.md`.
- **Gap:** No Kaggle/Colab T4 QLoRA fine-tune has been run yet on accumulated consented runs to compare a fine-tuned small open model (`fast` tier in `config/llm.json`) against the current baseline in `docs/RESEARCH_LOG.md`.
- **Acceptance Criteria:**
  - Once sufficient labelled findings / healed steps exist, train a QLoRA triage or healer adapter, serve via OpenAI-compatible endpoint in `config/llm.json`, run `npm run eval`, and record the comparison in `docs/RESEARCH_LOG.md`.

---

## 4. Next Session Pickup (Optimisation & Real-Time Testing)

See `docs/IMPROVEMENTS_PHASE.md` Sections 3–4 for the current status (Tracks 1–3, Report Clarity, and Frontend UX complete on `main`), local `npm start` + live website verification checklist, and diagnostic workflow for analyzing tomorrow's real-time test reports. Note: keep user-local `.gitignore` edits and `website reports/` untracked/uncommitted.
