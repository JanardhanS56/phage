# Phage – Teammate Handoff Guide (Start at Phase 8)

Current checkpoint on `main`: **`phase-7-done`** (Phases `0`–`7` + `3.5` complete, merged, tagged, and pushed; `16` test files, `58` tests passing offline and with live DB/keys).

---

## 1. First-Time Machine Setup (With Shared `.env`)

1. Clone the repository and check out `main`:
   ```bash
   git clone https://github.com/JanardhanS56/phage.git
   cd phage
   git checkout main
   git pull origin main
   ```
2. Place the shared `.env` file in the repository root (`d:\phage\.env` or `./.env`). Never commit it (`.gitignore` excludes `.env`, `data/`, `reports/`, `node_modules/`).
3. Install dependencies and Playwright Chromium (Node `>= 20`):
   ```bash
   npm ci
   npx playwright install chromium
   ```
4. Verify offline CI test mode (must always pass with no DB and no network):
   - Windows PowerShell:
     ```powershell
     $env:DATABASE_URL=' '; $env:LLM_MOCK='1'; npm test
     ```
   - bash/zsh:
     ```bash
     DATABASE_URL=' ' LLM_MOCK=1 npm test
     ```
5. Verify live `.env` connections (optional sanity check before Phase 8 live runs):
   ```bash
   npm run migrate       # Idempotent; 001_init.sql is already applied on Neon
   npm run models:check  # Confirms NVIDIA, OpenRouter, and Groq keys + config/llm.json IDs
   npm run llm:ping      # Makes one fast-tier JSON health check call
   ```

---

## 2. Current State (Phases 0–7 Built & Verified)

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

### Remaining Phases (8–14)
- **Phase 8 (Next):** `src/planner/schema.js`, `src/planner/plan.js` (stubbed)
- **Phase 9:** `src/executor/{run-test,locate,heal,operator}.js` (stubbed) + wire Phases 6–9 into `src/orchestrator/run.js`
- **Phase 10:** `src/triage/triage.js`, `src/report/build.js`, `web/report.html`, `PATCH /api/findings/:id`
- **Phase 11:** `src/ops/{metrics,diagnostics}.js`, `web/ops.html`, `docs/OPERATIONS_EVIDENCE.md`
- **Phase 12:** `benchmarks/*.json`, `src/eval/{evaluate,metrics}.js`
- **Phase 13 (Optional):** PDF/DOCX/OpenAPI/CSV/image spec parsers + `src/export/dataset.js`
- **Phase 14:** Diagrams, `docs/ARCHITECTURE.md`, `docs/OVERVIEW.md`, hygiene & submission checklist

---

## 3. Rules to Avoid Mistakes & Sidetracking

1. **One phase at a time.** Start with Phase 8 ONLY. Do not jump into Phase 9 while implementing Phase 8.
2. **Do not rewrite Phases 0–7.** Reuse existing APIs:
   - LLM calls: `complete(...)` in `src/llm/router.js` (never import `openai` elsewhere)
   - Skills: `selectSkills(...)` in `src/llm/skills.js`
   - Browser & safety: `launchBrowser`, `createRoleContext`, `captureSnapshot`, `executeAction`, `createVault`, `createRunGuards`, `attachDetectors`, `collectFindings`
   - Explorer & auth: `crawlSite`, `buildSiteMap`, `detectLoginWall`, `authenticateRole`, `askUser`
   - DB & events: `src/db/repo.js` + `emit(...)` in `src/orchestrator/events.js` (all writes automatically call `redact()`)
3. **Never change `db/migrations/001_init.sql`, the Action protocol (`src/browser/actions.js`), or `web/styles/tokens.css`** without explicit user approval.
4. **Keep `tests/orchestrator.test.js`, `tests/server.test.js`, and `tests/e2e-phase2.test.js` green** — pass `llmMock: true` in unit test route configs and preserve `executeRun(..., { inspectPage })` compatibility until Phase 9 replaces the placeholder pipeline cleanly.
5. **Git workflow (`AGENTS.md`):**
   - Branch `phase-<N>-<short-name>` from up-to-date `main` (e.g. `phase-8-planner`)
   - Small Conventional Commits (`<= ~150` lines each), never commit red `npm test`, push every 1–3 commits
   - Before every commit run `git status` and ensure `.env`, `data/`, `reports/`, `node_modules/` are NOT staged
   - End of phase: append entry to `docs/PROGRESS.md`, merge `--no-ff` into `main`, tag `phase-<N>-done`, push `main` and tag.

---

## 4. Antigravity Prompt for Teammate (Workspace Setup + Phase 8)

Paste this prompt into a fresh Antigravity conversation in the cloned `phage` workspace:

```text
You are taking over as lead developer of "Phage" (AI QA engineer) starting at Phase 8. Phases 0–7 are already complete and tagged (`phase-7-done`) on `main`.

1. Context load (read ONLY these before doing anything):
   - `AGENTS.md`
   - `docs/HANDOFF.md`
   - `docs/PROGRESS.md`
   - `docs/MASTER_PROMPT.md` (Preamble + Phase 8)
   - `docs/BASEPLAN.md` (sections 3, 4, 7, 8, 10)
   - `prompts/planner.md`, `skills/*.md`
   - `src/planner/*`, `src/browser/actions.js`, `src/llm/router.js`, `src/llm/skills.js`, `src/db/repo.js`, `tests/fixtures/llm/planner.json`
   - Never read or print `.env` secrets.

2. Environment & baseline verification:
   - Run `git log --oneline -10`, `git status`, `git tag`.
   - Confirm `.env` is present (shared by teammate; do not print it) and run:
     - `DATABASE_URL=' ' LLM_MOCK='1' npm test` (PowerShell: `$env:DATABASE_URL=' '; $env:LLM_MOCK='1'; npm test`)
     - `npm run models:check`
   - Confirm `main` is clean at `phase-7-done` with all 16 test files (58 tests) passing before creating any branch.

3. Strict rules:
   - Implement ONLY Phase 8 (`Planner`) on branch `phase-8-planner` created from `main`. Do not start Phase 9.
   - Follow the Git workflow in `AGENTS.md` (Conventional Commits <= ~150 lines, push frequently, never commit red `npm test`, never stage `.env`/`data/`/`reports/`/`node_modules/`).
   - Do not modify Phases 0–7 modules unless wiring an explicit import, and do not change `db/migrations/001_init.sql`, `ActionSchema`, or UI color tokens without asking.
   - All LLM calls must go through `src/llm/router.js`, support `LLM_MOCK=1` offline, redact secrets, record `llm_calls`, and emit `agent_events`.

4. Phase 8 completion & handoff:
   - Run Phase 8 acceptance checks (both offline `DATABASE_URL=' ' LLM_MOCK='1' npm test` and real-key verification if requested).
   - Append Phase 8 entry to `docs/PROGRESS.md` (Done / How to run / New dependencies / Known gaps).
   - Commit, push branch, merge `--no-ff` into `main`, tag `phase-8-done`, push `main` and the tag.
   - Report commits, acceptance results, and `PROGRESS.md` entry, then wait for my "go" for Phase 9.
```

For **Phases 9–14**, paste the same structure replacing `8` with `<N>`, `phase-8-planner` with `phase-<N>-<short-name>`, and updating the file list to only the modules Phase `<N>` touches.
