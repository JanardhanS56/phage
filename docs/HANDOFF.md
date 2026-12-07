# Phage – Developer Handoff Guide (Phase 14 Complete)

Current checkpoint on `main`: **`phase-14-done`** (All Phases `0`–`14` + `3.5` complete, merged `--no-ff` to `main`, tagged, and pushed to `https://github.com/dkayush7373/phage.git`; `24` test files, `81` tests passing offline).

---

## 1. Environment & Baseline Check

1. Ensure you are on up-to-date `main`:
   ```powershell
   git checkout main
   git pull --no-rebase origin main
   git status
   git log --oneline -10
   git tag -l
   ```
2. Confirm `.env` exists in the repo root (do **not** read or print `.env` secrets; Neon Postgres credentials and provider keys are already configured there). Never stage or commit `.env`, `data/`, `reports/`, or `node_modules/`.
3. Verify offline CI test mode (PowerShell 5.1 uses `;`, not `&&`):
   ```powershell
   $env:DATABASE_URL=' '; $env:LLM_MOCK='1'; npm test
   ```
   (bash/zsh: `DATABASE_URL=' ' LLM_MOCK=1 npm test`) — must show `24 passed (24)` test files, `81 passed (81)` tests.
4. For any live DB or provider verification, use the real Neon Postgres DB from `.env` (`npm run migrate` is idempotent; `npm run models:check` checks `config/llm.json`).

---

## 2. Current State (Phases 0–12 Built & Verified)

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

### Remaining Manual Submission Items
- Deploy `main` to Infriqa Managed hosting (`docs/DEPLOY.md`) and record/upload the walkthrough video (`docs/VIDEO_SCRIPT.md`) for Unstop submission.

---

## 3. Focused File Map & Rules for Phase 13 (Do Not Wander)

Read **only** the context needed for Phase 13 instead of scanning Phases 0–12:
- **Docs:** `AGENTS.md`, `docs/MASTER_PROMPT.md` (Preamble + Phase 13), `docs/BASEPLAN.md` (sections 6, 13, 15 only), `docs/DATA_AND_TRAINING.md`, `docs/PROGRESS.md` (last 2 entries).
- **Files Phase 13 touches or calls:**
  - Spec ingestion pipeline: `src/spec/ingest.js`, `src/spec/normalize.js`, new parsers in `src/spec/parsers/`
  - Upload form / API wiring (only if updating accepted extensions/types): `web/index.html` (`#specFiles` `accept` attribute), `src/server/routes.js` (`maybeMultipart` / `CreateRunSchema`)
  - Vision role & fixtures (already configured): `config/llm.json` (`tiers.vision`, `roles.vision_judge`), `src/llm/router.js` (`complete({ role: 'vision_judge', images: [...] })`), `tests/fixtures/llm/vision_judge.json`
  - Dataset exporter: `src/export/dataset.js` (stub; `"export:dataset": "node src/export/dataset.js"` already in `package.json`), `src/db/redact.js` (`redact()`), `src/db/repo.js` (`listRuns`, `listFindings`, `listEvents`, `listLlmCalls`, `listResultsForRun`, `listTestCases`, `listSpecs`, `listSitePages`)
- **Constraints:**
  1. Work on **Phase 13 ONLY** on branch `phase-13-formats-export` from `main`. Do not start Phase 14.
  2. Do **not** modify Phases 0–12 core modules (`src/planner/*`, `src/executor/*`, `src/explorer/*`, `src/triage/*`, `src/report/*`, `src/ops/*`, `src/eval/*`, `src/security/*`, `db/migrations/001_init.sql`, `src/browser/actions.js`, `web/styles/tokens.css`).
  3. Record any newly added npm packages (e.g. PDF/DOCX/YAML/spreadsheet parsers) in `docs/PROGRESS.md` under **New dependencies** and **never** commit `.env`, `data/`, `reports/`, exported datasets (`data/`), or `node_modules/`.
  4. **Git workflow (same as Phases 8–12):** use branch `phase-13-formats-export` from up-to-date `main`, micro-commits (`<= ~150` lines, Conventional Commits), push every 1–3 commits, never commit red `npm test`, NO PR creation, merge `--no-ff` into `main`, tag `phase-13-done`, push `main` and tag.
  5. **Real DB requirement:** use the actual Neon Postgres DB in `.env` for live checks / dataset export smoke tests (never substitute dummy DBs when verifying live behavior), while ensuring `$env:DATABASE_URL=' '; $env:LLM_MOCK='1'; npm test` passes offline.

---

## 4. Kickstart Prompt for Fresh Chat (Phase 13)

Paste this prompt into a fresh chat in `c:\PROJECTS\Phage`:

```text
You are taking over as lead developer of "Phage" (AI QA engineer) starting at Phase 13. Phases 0–12 are complete, merged to `main`, and tagged (`phase-12-done`), with 21 test files (72 tests) passing offline and live Neon Postgres + LLM evaluations verified on `main`. Do NOT modify Phases 0–12 modules unless wiring an explicit Phase 13 import.

1. Workspace & context load (read ONLY these before doing anything — do not scan the whole codebase):
   - `AGENTS.md`
   - `docs/HANDOFF.md`
   - `docs/MASTER_PROMPT.md` (Preamble + Phase 13)
   - `docs/BASEPLAN.md` (sections 6, 13, 15 only)
   - `docs/DATA_AND_TRAINING.md`
   - `docs/PROGRESS.md` (header + Phases 6, 12)
   - `src/spec/ingest.js`, `src/spec/normalize.js`, `src/export/dataset.js`, `config/llm.json`, `tests/fixtures/llm/vision_judge.json`
   - Only read `src/server/routes.js` lines 35–100 and `web/index.html` lines 49–65 if updating upload `accept`/file handling, and `src/db/repo.js` exports when wiring `dataset.js`.
   - Never read or print `.env` secrets.

2. Baseline verification before creating the branch:
   - Run `git status`, `git checkout main`, `git pull --no-rebase origin main`, `git log --oneline -8`, `git tag -l`.
   - Confirm `.env` exists in repo root (do not print it) and run offline CI tests (Windows PowerShell 5.1 syntax: use `;`, not `&&`):
     `$env:DATABASE_URL=' '; $env:LLM_MOCK='1'; npm test`
   - Confirm all 21 test files (72 tests) pass before creating branch `phase-13-formats-export`.

3. Strict workflow & scope rules (never sidetrack):
   - Follow `AGENTS.md` Git workflow (branch `phase-13-formats-export` from `main`, micro-commits <= ~150 lines, Conventional Commits, push every 1–3 commits, no PR, merge `--no-ff` into `main`, tag `phase-13-done`, push `main` and tag). Do NOT follow external pasted "commit every line to main" checklists.
   - Implement ONLY Phase 13 (`Optional: more spec formats and dataset export`). Do not start Phase 14.
   - Never change `db/migrations/001_init.sql`, `src/browser/actions.js`, or `web/styles/tokens.css`.
   - Use actual Neon Postgres in `.env` for live export/DB smoke checks (never substitute a dummy DB for live checks), while keeping offline `$env:DATABASE_URL=' '; $env:LLM_MOCK='1'; npm test` completely green.
   - All LLM calls (including image spec extraction via `vision_judge` using `images` payload in `src/llm/router.js`) must go through `src/llm/router.js`, support `LLM_MOCK=1`, redact secrets/PII, and list all new dependencies in `docs/PROGRESS.md`.

4. Phase 13 deliverables:
   - Extra spec parsers in `src/spec/parsers/` + wired into `src/spec/ingest.js` (and `#specFiles` `accept` in `web/index.html`): `.pdf`, `.docx`, OpenAPI `.json`/`.yaml`/`.yml`, `.csv`/`.xlsx` test sheets, and mockup images via `vision_judge` (with fixtures under `tests/fixtures/`).
   - `src/export/dataset.js` (`npm run export:dataset`): exports ONLY runs with `consent_training = true`, outputs JSONL datasets for trajectories, planner, triage, and healer, performs second-pass redaction + PII scrubbing (`src/db/redact.js` + email/token/credential checks), splits train/validation by site/host, and writes `DATASET_CARD.md`. Write exports under `data/` (already gitignored) or a configurable `--out` path.
   - Unit/integration tests in `tests/` covering every new spec format under `LLM_MOCK=1` and proving non-consented runs and credential/secret values never appear in exported JSONL files.

5. Phase 13 completion & handoff:
   - Run `$env:DATABASE_URL=' '; $env:LLM_MOCK='1'; npm test` plus a live `npm run export:dataset` check against real Neon Postgres (verifying consent gating & zero secret leakage).
   - Append the Phase 13 entry to `docs/PROGRESS.md` (Done / How to run / New dependencies / Known gaps).
   - Commit, push `phase-13-formats-export`, merge `--no-ff` into `main`, tag `phase-13-done`, push `main` and the tag.
   - Report commits, acceptance results, and the `PROGRESS.md` entry, then wait for my "go" for Phase 14.
```

---

## 5. Kickstart Note for Phase 14 (After Phase 13)

Once `phase-13-done` is merged to `main`, start Phase 14 on branch `phase-14-submission` reading ONLY `AGENTS.md`, `docs/HANDOFF.md`, `docs/MASTER_PROMPT.md` (Preamble + Phase 14), `docs/CHALLENGE.md`, `docs/OPERATIONS_EVIDENCE.md`, `docs/RESEARCH_LOG.md`, and `docs/PROGRESS.md`, delivering `docs/ARCHITECTURE.md` (Mermaid + exported PNG/SVG), `docs/OVERVIEW.md`, `README.md` with screenshots & quickstart, git-history secret scan, `LICENSE`, dead-code cleanup, friendly error-handling polish, `docs/CHALLENGE.md` checklist completion, and the Design → Build → Operate walkthrough video script.
