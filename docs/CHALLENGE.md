# Infriqa challenge: plan and checklist

Source: the challenge text you pasted (Infriqa "Design. Build. Operate. Challenge", run on Unstop + Infriqa).

## Key dates (IST)
- Registration deadline: **5 Dec 2026, 11:59 PM** (already passed: confirm you are registered on Unstop AND have an Infriqa account; they are separate).
- Submission deadline: **20 Dec 2026, 11:59 PM**. Aim to submit by **19 Dec evening** (buffer for upload problems).
- Phase 2 (6–20 Dec): "detailed Deploy/Operate instructions will be shared as you progress": check the Infriqa portal/Unstop announcements and paste them into `docs/PROGRESS.md` Open items.

## Judging → what we build and show
| Pillar | Weight | Phage evidence |
|---|---|---|
| Design | 25% | `docs/ARCHITECTURE.md` diagrams: agent roles, orchestrator state machine, LLM router/key pool, data model, deployment topology. Clear reasoning on cost and safety. |
| Build | 30% | Working app, real agent loop, multi-provider router, spec ingestion, executor + healer, DB, CI/CD (GitHub Actions), tests. Public repo. |
| Operate | 30% | Live URL, `/healthz`, `/metrics`, Ops dashboard, per-run diagnostics, structured logs, cost baseline vs optimised, fault-injection demo (provider 429s), security hardening (passcode, SSRF guard, rate limits), CI audit. See `docs/OPERATIONS_EVIDENCE.md`. |
| Innovation, value, demo | 15% | Deterministic-first cost design, replay mode, secrets-never-reach-LLM design, real bugs found on real sites, 5% for a clear video. |

## Required deliverables (Unstop)
- [x] Problem and solution overview (`README.md` top + `docs/OVERVIEW.md`)
- [x] System architecture diagrams (`docs/ARCHITECTURE.md`, exported PNG/SVG in `docs/diagrams/`)
- [x] Working application (Phases 0–14 complete, offline CI + live `satvam` evaluations verified)
- [ ] Live deployment URL (container + `ACCESS_PASSCODE` ready in `Dockerfile`/`docs/DEPLOY.md`; deploy `main` to Infriqa and paste live URL + passcode into Unstop submission)
- [x] Operational evidence (`docs/OPERATIONS_EVIDENCE.md` + screenshots in `docs/screenshots/`)
- [x] Public GitHub repository (no secrets in non-test history; `.env` ignored; MIT `LICENSE` added)
- [ ] Walkthrough video covering Design → Build → Operate and how Infriqa was used (script ready in `docs/VIDEO_SCRIPT.md`; record & upload before 19 Dec)

## Day plan (today is 7 Dec)
| Date | Phases | Goal |
|---|---|---|
| 7–8 Dec | 0, 1, 2 | Repo, DB, server + UI shell with live log |
| 9 Dec | 3 | **Deploy the skeleton to Infriqa early** (find infra problems while there is time) |
| 10–11 Dec | 4, 5, 6 | LLM router, browser layer + detectors, core spec formats |
| 12–13 Dec | 7, 8 | Explorer + login/ask_user, planner |
| 14–15 Dec | 9, 10 | Executor/healer/replay, triage + reports + labelling |
| 16 Dec | 11 | Operate: metrics, ops dashboard, fault injection, CI |
| 17 Dec | 12 | Evaluation on real benchmark sites, cost baseline vs optimised, evidence |
| 18 Dec | 13 (optional), 14 | Feature freeze. Diagrams, README, video |
| 19 Dec | – | Record video, submit. 20 Dec = emergency buffer only |

Cut order if time runs short: Phase 13 (extra spec formats, dataset export) → vision tier → saved sessions → operator escalation. Never cut: deploy, ask_user login, planner + executor, report, Ops page, evidence.
