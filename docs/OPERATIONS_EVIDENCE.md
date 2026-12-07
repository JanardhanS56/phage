# Operational evidence (fill in during Phases 11–12)

Judges want proof of diagnostics and performance/cost improvements. Collect real numbers here and screenshot the Ops page.

## 1. Cost and speed: baseline vs optimised
Same site, same spec, same options. Baseline = every role on the `smart` tier, cache off, no replay, no deterministic shortcuts. Optimised = default Phage.

| Metric | Baseline | Optimised | Change |
|---|---|---|---|
| LLM calls per run | | | |
| Tokens per run | | | |
| Cache hit rate | | | |
| Wall time | | | |
| Planner calls on replay run | | 0 | |
| Rate-limit (429) errors surfaced to the user | | | |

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
- [ ] No secrets in repo history (scan before making the repo public)
- [ ] `npm audit` in CI
- [x] Credentials absent from events, logs, DB and llm_calls (automated test) (`tests/redact.test.js`, `tests/explorer.test.js`, `tests/ops.test.js`)

## 5. Deployment/CI
- CI run link, Docker build time, deploy method on Infriqa, rollback procedure, env var handling.
