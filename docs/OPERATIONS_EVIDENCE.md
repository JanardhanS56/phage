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
- Result: run completed? ___  Calls retried/failed over: ___  Extra time: ___
- Screenshot of Ops page key-pool/provider panel.

## 3. Incidents and diagnostics
| Date | What happened | How diagnosed (which page/log/metric) | Fix |
|---|---|---|---|

## 4. Security hardening checklist
- [ ] Passcode gate on the live URL
- [ ] SSRF guard tested (localhost, 169.254.169.254, private ranges, redirects)
- [ ] Per-IP rate limit and runs/hour cap
- [ ] No secrets in repo history (scan before making the repo public)
- [ ] `npm audit` in CI
- [ ] Credentials absent from events, logs, DB and llm_calls (automated test)

## 5. Deployment/CI
- CI run link, Docker build time, deploy method on Infriqa, rollback procedure, env var handling.
