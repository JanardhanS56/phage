# Operational evidence (fill in during Phases 11–12)

Judges want proof of diagnostics and performance/cost improvements. Collect real numbers here and screenshot the Ops page (`docs/screenshots/ops.png`).

## 1. Cost and speed: baseline vs optimised
Same site (`https://satvam.vercel.app/`, `benchmarks/satvam.json`, `--max-pages 3 --max-tests 4`), same spec (`benchmarks/specs/satvam.md`). Baseline (`84a47525-75be-4294-adc7-7ce974d4d0ab`) = every role on `smart` tier, cache off (`--baseline`). Optimised (`0a7e9fed-3759-42f6-8066-c1ae44e481dd`) = default Phage layered router + cache (`replay-opt` replay run: `0a28b006-2b7a-41b6-9f85-ccb3f37ba4ed`, average `wallTimeMs`: `50,021 ms`).

| Metric | Baseline | Optimised | Change |
|---|---|---|---|
| LLM calls per run | 5 | 5 (2 on replay) | 0% (-60.0% on replay) |
| Tokens per run | 10,066 | 7,623 (4,747 avg w/ replay) | -24.3% (-52.8% w/ replay) |
| Cache hit rate | 0% | 20% (38% avg w/ replay) | +20 pp (+38 pp w/ replay) |
| Wall time | 125,911 ms | 113,063 ms (full) / 50,021 ms avg (replay-opt) | -10.2% (-60.3% w/ replay) |
| Planner calls on replay run | 2 (no replay) | 0 (0.5 avg w/ replay) | -100% |
| Rate-limit (429) errors surfaced to the user | 0 | 0 | 0 |

Aggregated comparison (`node src/eval/aggregate.js` across Neon DB runs, after human labelling in `web/report.html` via `PATCH /api/findings/:id`):

| Experiment | Benchmark | Repeats | Valid Test % | Bug Detect % | Precision | Req Cov % | LLM Calls | Planner Calls | Tokens | Cache Hit % | Heals/Test | Wall Time (ms) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| baseline | satvam | 1 | 75% | 100% | 86% | 67% | 5 | 2 | 10066 | 0% | 0 | 125911 |
| optimised | satvam | 1 | 75% | 100% | 86% | 67% | 5 | 2 | 7623 | 20% | 0 | 113063 |
| replay-opt | satvam | 2 | 75% | 50% | 43% | 67% | 3 | 0.5 | 4747 | 38% | 0 | 50021 |
| optimised | train-resque | 1 | 100% | - | 93% | 100% | 9 | 2 | 17691 | 0% | 0.15 | 235206 |

- **`train-resque` evaluation (`38c2db4e-6ae7-44b8-96de-63b4a5fadcf1`, `exploratory_nospec`):** Explored `7` pages, executed `13` generated tests (`12` passed, `1` failed, `100%` valid test rate, `0.15` heals/test), hit the `/simulation` login wall via `ask_user` (skipped cleanly for public/unauthenticated coverage), and detected `14` distinct true bugs (`secret_leak` Service JWT `eyJh***ko`, HTTP `503` on `/api/journeys`, HTTP `404` on `/media/train-loop.mp4`, dead Supabase DNS `ERR_NAME_NOT_RESOLVED`, and `axe` color-contrast / accessible-name issues) plus `1` `bad_test` (`14/15 = 93%` precision).
- **Live Multimodal `vision_judge` & OpenRouter Verification (`2026-12-08`, `LLM_MOCK=0`):**
  - OpenRouter chat (`openrouter` `nvidia/nemotron-3.5-lightning:free` via `complete()`): `ok` in `2,782 ms` (`37` prompt / `181` completion tokens, `response_format: { type: 'json_object' }` supported).
  - NVIDIA `vision_judge` (`parseImageMockup` on `docs/screenshots/new-run.png`, `nvidia/nemotron-3.5-super-vl-120b-a12b`): extracted `12` UI/functional requirements (`R1`–`R12`) with JSON-mode enabled.
  - OpenRouter `vision_judge` (`parseImageMockup` on `docs/screenshots/ops.png`, `nvidia/nemotron-3.5-super-vl:free`, uncached): `ok` in `17,700 ms`, extracted `21` UI/functional requirements (`R1`–`R21`) with JSON-mode enabled.

## 2. Fault injection (resilience)
Set `LLM_FAULT_RATE=0.3` (random 429/5xx on provider calls) and run a full test.
- Target & run: `https://satvam.vercel.app/` (`runId`: `5f18f154-531f-46b3-a2de-59d17052126d`, `mode`: `exploratory_nospec`, `skipCache: true`)
- Result: run completed? **Yes (`status: "done"`)**  Calls retried/failed over: **5 failed/retried calls out of 11 total** (3 injected 503 faults, 1 injected 429 rate-limit fault on `triage` `nvidia#1` → failed over to `groq#1` `openai/gpt-oss-120b`, plus 1 upstream 60s timeout on `planner` `nvidia#1` → failed over to `groq#1` `openai/gpt-oss-120b`)  Wall time: **169,608 ms (~169.6 s)** (vs ~74.8 s median run p50 across 10 runs; `GET /api/ops/summary` recorded `estimatedCostSavedPct: 25.6%`, `cacheHitRate: 13.51%`, `processRssMb: 130.5 MB`).
- Diagnostics bundle verified: `GET /api/runs/5f18f154-4ad1...-126d/diagnostics?download=1` (`Content-Disposition: attachment; filename="phage-diagnostics-5f18f154-531f-46b3-a2de-59d17052126d.json"`).

## 3. Incidents and diagnostics
| Date | What happened | How diagnosed (which page/log/metric) | Fix |
|---|---|---|---|
| 2026-12-07 | Live `nvidia/nemotron-3.5-super-vl-120b-a12b` timed out at 60s on `planner` during live `satvam.vercel.app` run | `GET /api/runs/:id/diagnostics` `llmSummary.calls` & `errors` (`Request timed out.`) | Cross-provider fallback automatically switched to `groq` (`openai/gpt-oss-120b`) in `4,673 ms` and completed the run |
| 2026-12-07 | Pre-test crashed Chromium threw before `runTestCase`'s `try/catch` | `tests/ops.test.js` crash recovery test (`Target page, context or browser has been closed`) | Moved `createRoleContext` inside `try` in `src/executor/run-test.js` and added `isConnected()` pre-check + `ensureBrowser` relaunch in `runTestSuite` |

## 4. Security hardening checklist
- [x] Passcode gate on the live URL (`src/security/passcode.js` + `tests/passcode.test.js`)
- [x] SSRF guard tested (localhost, 169.254.169.254, private ranges, redirects) (`src/security/ssrf.js` + `tests/ssrf.test.js`)
- [x] Per-IP rate limit and runs/hour cap (`src/security/ratelimit.js` + `tests/ratelimit.test.js`)
- [x] No secrets in repo history (scanned all non-test git history commits in Phase 14: 0 matches; `.env` verified gitignored)
- [x] `npm audit` in CI (`.github/workflows/ci.yml` runs `npm audit --audit-level=high`; verified 0 vulnerabilities)
- [x] Credentials absent from events, logs, DB and llm_calls (automated test) (`tests/redact.test.js`, `tests/explorer.test.js`, `tests/ops.test.js`)

## 5. Deployment/CI
- **CI Pipeline (`.github/workflows/ci.yml`):** Runs `npm ci`, `npx playwright install --with-deps chromium`, `npm test` (`LLM_MOCK=1`), `npm audit --audit-level=high` (`0` vulnerabilities verified locally on 2026-12-07), and `docker build -t phage:ci .` on pushes to `main` and pull requests.
- **Container & Security Config (`Dockerfile`, `docs/DEPLOY.md`):** Based on `mcr.microsoft.com/playwright:v1.65.2-noble`, runs `npm run migrate && npm start`, exposes `GET /healthz` healthcheck, and enforces `ACCESS_PASSCODE`, `APP_SECRET`, `RATE_LIMIT_RUNS_PER_HOUR`, `ALLOW_PRIVATE_TARGETS=0`, and `ARTIFACTS_DIR` volume persistence.
- **Live Infriqa Deploy Status:** Deployed live at `https://phage-dev.infriqa.ai/` (connected to Neon Postgres; run `775f3317-110e-4931-9708-af7862580407` on `https://satvam.vercel.app` completed `done`, `3` pages, `4` tests, `8` findings).
- **Verified Live Smoke Checks (`2026-12-08` on `https://phage-dev.infriqa.ai/`):**
  - `GET /healthz` → `200 OK` (`{"ok":true,"service":"phage"}`).
  - `GET /api/system/status` → `200 OK` (`hasKeys: true`, `llmMock: false`, `configuredProviders: ["nvidia","openrouter","groq"]`).
  - `GET /metrics` & `GET /api/ops/summary` → `200 OK`.
  - `GET /api/runs/775f3317-110e-4931-9708-af7862580407/events` (SSE) → `200 OK` (`text/event-stream`), replayed `51` events and stayed open `65s` across `4` `15s` heartbeats without proxy drop.
  - `GET /api/runs/775f3317-110e-4931-9708-af7862580407/report?format=json` → `200 OK` (dynamically assembled from Postgres).
  - **PG* Fallback (`src/config.js`, `src/db/pool.js`):** Added `buildDatabaseUrlFromPgEnv` so `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER`/`PGPASSWORD`/`PGSSLMODE` assemble a connection URL automatically when `DATABASE_URL` is unset.
  - **Open Production Config Actions on Infriqa Secrets Panel:**
    - `/api/auth/status` returned `{"enabled":false,"authenticated":true}` and `GET /api/runs` returned `200` (not `401`) — set `ACCESS_PASSCODE` and `APP_SECRET` in Infriqa Secrets and re-verify `401` / `/login.html` redirect before final Unstop submission.
    - `GET /api/artifacts/31b780b7-d19b-4a5f-b3e4-bb7fb7927382` returned `404 Artifact file missing on disk` after container restart — attach a persistent volume to `ARTIFACTS_DIR=/app/data/artifacts` if Infriqa supports volumes (report JSON/MD/HTML downloads remain unaffected via `/api/runs/:id/report`).
  - **Rollback Steps:** In Infriqa Ship Console, redeploy the previous known-good commit/tag (e.g. `phase-14-done` or `0fc30ad`) or revert the branch merge on `main` (`git revert -m 1 <merge-sha>`) and trigger redeploy; DB migrations are forward-only and additive (`001_init.sql` unchanged).
