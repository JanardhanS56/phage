# Research log (for your project report)

Keep adding to this file as you build. Suggested report outline:

1. Problem: manual QA is slow; small teams skip it. LLM agents can browse and test.
2. Related ideas: browser automation (Playwright), accessibility-tree observations, LLM web agents, self-healing tests.
3. System design: pipeline, roles, router, skills, safety, secrets handling (copy from BASEPLAN, add diagrams).
4. Cost engineering: deterministic-first design, tiering, key pool, caching, replay mode.
5. Evaluation: benchmark sites, planted bugs, metrics, ablations (tables from `npm run eval`).
6. Data and learning loop: labels, dataset, small-model fine-tune results (if done).
7. Limitations: CAPTCHAs, heavy canvas/WebGL apps, flaky third-party widgets, non-determinism of LLMs, free-tier rate limits.
8. Ethics: permission to test, no credential retention, consent for training data.

## Experiment log
| Date | Experiment | Config | Sites | Result | Notes |
|---|---|---|---|---|---|
| 2026-12-07 | `baseline` | `--baseline` (smart tier, cache off, max-pages 3, max-tests 4) | `https://satvam.vercel.app/` | `validTestRate=75%`, `bugDetect=100%`, `precision=86%`, `reqCov=67%`, `5` LLM calls (`2` planner), `10,066` tokens, `0%` cache hit, `125,911 ms` | Run `84a47525-75be-4294-adc7-7ce974d4d0ab` |
| 2026-12-07 | `optimised` | Layered router (`fast`/`smart`), prompt cache on, max-pages 3, max-tests 4 | `https://satvam.vercel.app/` | `validTestRate=75%`, `bugDetect=100%`, `precision=86%`, `reqCov=67%`, `5` LLM calls (`2` planner), `7,623` tokens (`-24.3%`), `20%` cache hit, `113,063 ms` (`-10.2%`) | Run `0a7e9fed-3759-42f6-8066-c1ae44e481dd` |
| 2026-12-07 | `replay-opt` | Full + `--replay` (`2` repeats, max-pages 3, max-tests 4) | `https://satvam.vercel.app/` | Avg `75%` valid tests, `3` LLM calls (`0` planner on replay), `4,747` tokens (`-52.8%`), `38%` cache hit, `50,021 ms` (`-60.3%`) | Runs `7290cbb9-6f76-466e-829a-5c3d1d26e17b`, `0a28b006-2b7a-41b6-9f85-ccb3f37ba4ed`; `precision=43%` after labelling |
| 2026-12-08 | `optimised` (`train-resque`) | Layered router (`fast`/`smart`), exploratory_nospec, `ask_user` skip-auth | `https://train-resque.vercel.app` | `validTestRate=100%`, `precision=93%` (`14/15` distinct findings labelled), `reqCov=100%`, `9` LLM calls (`2` planner), `17,691` tokens, `0.15` heals/test, `235,206 ms` | Run `38c2db4e-6ae7-44b8-96de-63b4a5fadcf1`; detected Service JWT leak (`eyJh***ko`), `503 /api/journeys`, `404 /media/train-loop.mp4`, dead Supabase DNS, and `axe` violations |

## Decisions and why
- 2026-12-07: Deterministic parsers + exact/fuzzy semantic locators run before any LLM call; only `planner` and `triage` default to `smart` tier while `spec_normalizer`, `explorer`, `healer`, and initial `operator` steps run on `fast`, reducing live tokens by `24.3%` on fresh runs and `52.8%` across replay pairs without losing issue detection.
- 2026-12-08: Updated `src/eval/aggregate.js` to group runs by `(experiment, benchmark)` and recompute `findingPrecision` from live `findings.human_label` rows, and wired `ask_user` CLI prompting + `--skip-auth` into `src/eval/evaluate.js` so authenticated targets like `train-resque.vercel.app` (`/simulation`) never hang non-interactive benchmark runs while still allowing runtime credentials strictly in the memory vault.
