# MASTER PROMPT – Phage, phase by phase

How to use: paste the **Preamble** and then ONE phase block into Antigravity. Wait until it reports acceptance checks green and `docs/PROGRESS.md` updated. Review, commit, then paste the next phase. Schedule and cut order: `docs/CHALLENGE.md`.

## Preamble (paste at the start of EVERY phase)

```
You are building "Phage", an AI QA engineer for small/medium websites. Before doing anything:
1. Read AGENTS.md, docs/BASEPLAN.md and docs/PROGRESS.md.
2. Do ONLY the phase below. Do not start later phases.
3. Do not change architecture, action protocol, DB schema or UI palette without asking me.
4. LLM output is JSON validated by zod; never execute it as code. Secrets never go to LLMs, logs or DB.
5. When done: run the acceptance checks, append an entry to docs/PROGRESS.md
   (done / how to run / new dependencies / known gaps), then stop and summarise.
```

---

## Phase 0 – Setup
```
PHASE 0.
- npm install: express, helmet, playwright, @axe-core/playwright, openai, zod, pg, dotenv, multer, vitest (dev). List them in PROGRESS.md.
- npx playwright install chromium.
- src/config.js: load .env, parse comma-separated key lists, typed config with defaults from .env.example. Never print secrets.
- src/logger.js: structured JSON logger with a redaction hook and run-id support.
- src/server/index.js: Express app, GET /healthz, serves web/, graceful shutdown.
- Fill remaining module stubs only with exported function signatures that throw "not implemented".
- tests/config.test.js.
ACCEPTANCE: npm test green; npm start serves /healthz.
```

## Phase 1 – Database
```
PHASE 1.
- src/db/pool.js (pg Pool from DATABASE_URL, ssl for Neon), src/db/migrate.js (applies db/migrations/*.sql in order, tracks in schema_migrations).
- src/db/redact.js: redact(value) removes vault values, API-key-looking strings, Authorization headers and password-like fields from nested objects/strings. Thorough unit tests.
- src/db/repo.js: small functions per table (createRun, updateRun, insertEvent, insertLlmCall, insertTestCase, insertResult, insertFinding, labelFinding, getRun, listRuns...). All writes call redact().
- Missing DATABASE_URL => clear error. Tests use a mocked pg or TEST_DATABASE_URL.
ACCEPTANCE: npm run migrate creates all tables on Neon; repo + redact tests green.
```

## Phase 2 – Server, events, UI shell
```
PHASE 2.
- src/orchestrator/events.js: emit(runId,{type,role,payload}) assigns seq, redacts, stores in agent_events, pushes to SSE subscribers.
- src/server/*: POST /api/runs (multipart: url, spec files/pasted text, options, authorization_confirmed, consent_training), GET /api/runs, GET /api/runs/:id, GET /api/runs/:id/events (SSE, ?since=seq, heartbeat 15s), POST /api/runs/:id/answer (ask_user), POST /api/runs/:id/cancel, GET artifacts. In-process queue honouring MAX_CONCURRENT_RUNS. Reject runs without authorization_confirmed.
- orchestrator/run.js: state machine with a placeholder pipeline: open the URL, snapshot, emit events, finish (proves plumbing end to end).
- web/: index.html (New run), run.html (live log + latest screenshot + stats + ask_user modal), history.html. Vanilla JS, desktop layout. web/styles/tokens.css is already defined (pale yellow 60 / black 30 / white 10); build app.css on it. Inline SVG icons and a Phage logo (bacteriophage glyph). Status via icon+text, hover = invert.
ACCEPTANCE: paste a real URL, watch events stream live, refresh and the log restores from DB, ask_user modal works with a test event, cancel works. Describe the colour usage.
```

## Phase 3 – Deploy skeleton, security, CI (do this EARLY)
```
PHASE 3.
- Security: src/security/passcode.js (ACCESS_PASSCODE gate on UI and API, cookie session), ratelimit.js (per-IP, RATE_LIMIT_RUNS_PER_HOUR), ssrf.js (reject non-http(s), localhost, private/link-local/metadata IPs unless ALLOW_PRIVATE_TARGETS=1; resolve DNS and re-check; re-check after redirects). Unit tests for each, including 127.0.0.1, 169.254.169.254, 10.x, IPv6 loopback, DNS names resolving to private IPs.
- Dockerfile: official Playwright image matching the installed Playwright version, runs migrations then starts. .dockerignore. Healthcheck.
- .github/workflows/ci.yml already exists: make it pass.
- Ask me for Infriqa's deploy instructions; document in docs/DEPLOY.md what was done. Deploy the skeleton and confirm the live URL shows the UI, /healthz, passcode gate, and that a placeholder run can open a page in headless Chromium inside the container (check memory use).
ACCEPTANCE: live URL works behind the passcode; SSRF tests green; CI green; docs/DEPLOY.md written.
```

## Phase 4 – LLM router and skills loader
```
PHASE 4. Implement src/llm/* per BASEPLAN section 9:
- providers.js (OpenAI SDK per provider base URL), keypool.js (per-key token bucket, cooldown on 429 honouring Retry-After, round-robin, aliases like nvidia#1),
  router.js `complete({run, role, system, user, schema, skills, images?})`: tier from config/llm.json roles, candidates/keys, fallback, escalate tier after repeated invalid JSON, provider circuit breaker,
  json.js (strip fences, parse, zod-validate, one repair retry), cache.js (llm_cache), budget.js (per-run calls/tokens; BudgetExceeded),
  skills.js (load skills/*.md frontmatter name/version/description/when; selectSkills(context) returns only relevant ones).
- LLM_FAULT_RATE env injects random 429/5xx to demonstrate resilience.
- Every call stored in llm_calls (redacted, key alias only) and emits an `llm_call` event.
- LLM_MOCK=1 returns fixtures from tests/fixtures/llm/<role>.json.
- scripts/models-check.js: GET /models per provider+key, print which IDs in config/llm.json are available/missing. Never print keys. Also scripts/llm-ping.js.
- Unit tests: key rotation on 429, cross-provider fallback, JSON repair, cache hit, budget exceeded, mock mode, fault injection.
ACCEPTANCE: npm test green offline; models:check works with real keys; llm-ping makes a real call.
```

## Phase 5 – Browser layer and passive detectors
```
PHASE 5. src/browser/*:
- session.js: Chromium (HEADLESS env, viewport VIEWPORT_WIDTH x VIEWPORT_HEIGHT), context per role, screenshot/trace helpers, per-action timeout 5s.
- snapshot.js: Observation = {url,title,refs:[{ref:'e1',role,name,tag,value?,state}],text excerpt (capped),diff vs previous}. Use the ARIA snapshot/accessibility tree; compact. resolveRef(ref) -> locator.
- actions.js: interpreter for the Action protocol (navigate,click,fill,select,check,press,hover,scroll,wait,back,assert) with zod schemas. Converts ref actions to semantic Locators for persistence. No eval.
- detectors.js: pageerror, console.error, failed requests, same-origin HTTP>=400, broken images, asset 404s (hint about path casing), dead internal links, axe-core serious/critical.
- secret-scan.js: scan same-origin JS bundles and inline scripts for API-key patterns (gsk_, sk-, nvapi-, AIza, AKIA, ghp_, JWT-like service keys, VITE_*KEY strings); report MASKED (first 4 + last 2 chars), severity critical; the full value must never be stored or emitted.
- vault.js: in-memory credentials: set(role,fields), get, substitute(string) for {{cred.role.field}}, listValues() for redaction, clear().
- guards.js: origin allowlist, destructive-action detector (name patterns) -> needs confirm, rate limit (ACTION_DELAY_MS), max pages/actions.
- Tests use tiny HTML fixtures served inside the test (tests/fixtures); not a demo app.
ACCEPTANCE: tests cover snapshot refs, each action, vault substitution, guards, every detector (incl. secret masking) on fixtures; npm test green.
```

## Phase 6 – Spec ingestion (core formats)
```
PHASE 6. src/spec/*:
- ingest(files/text) -> {format, rawText, requirements: Requirement[]}.
- Core formats now: pasted text, .md, .txt, user stories, Gherkin .feature. (PDF, DOCX, OpenAPI, CSV/XLSX, images are Phase 13.)
- normalize.js: structured input parsed without an LLM; unstructured text chunked to the `spec_normalizer` role. Ids R1..Rn, confidence, source.
- No spec => mode exploratory_nospec (requirements inferred later, flagged source:"inferred").
- Save to specs table; emit events; wire into POST /api/runs.
ACCEPTANCE: unit tests with small fixtures under LLM_MOCK; creating a run with each core format stores requirements.
```

## Phase 7 – Explorer, auth and ask_user
```
PHASE 7.
- explorer/crawl.js: BFS same-origin crawl (MAX_PAGES_PER_RUN) collecting title, ARIA snapshot (site_pages), forms/fields, links, buttons, SPA route changes; respects guards; runs passive detectors per page. LLM only for one fast-tier site-map summary.
- explorer/login-detect.js: login walls (password field, redirect to login, 401/403), sign-up, forgot-password.
- orchestrator/ask.js askUser({kind,question,fields,role}): emit event, run status waiting_user, await POST /answer (ASK_USER_TIMEOUT_MS), credentials go only into the vault.
- auth: log in using the login-flow skill + an operator loop (fast tier, escalate), verify success, keep the authenticated context per role. On failure ask again (max 2) or continue unauthenticated and say so.
- Emit events for every page visited and form discovered.
ACCEPTANCE: against a real site you own: crawl works, passive findings appear, a protected area triggers the credentials modal, after answering Phage logs in and crawls authenticated pages. Test greps events, logs, DB and llm_calls to prove the test password never appears.
```

## Phase 8 – Planner
```
PHASE 8.
- planner/schema.js: zod for TestCase/Step/Locator exactly as BASEPLAN section 4.
- planner/plan.js: requirements + site map + selected skills (form-testing, negative-testing, persistence-testing, assertion-writing, login-flow when relevant) -> TestCase[] via the `planner` role per prompts/planner.md. Post-validate: drop invalid tests (record reason), dedupe, cap by max_tests (default 25), ensure each requirement has >=1 test or a recorded reason.
- exploratory_nospec: first infer requirements from the site map (source:"inferred").
- Persist test_cases; emit events.
ACCEPTANCE: with LLM_MOCK and with a real key on a real site, a valid suite is produced and stored; dropped tests are logged with reasons; npm test green.
```

## Phase 9 – Executor, healer, operator, replay
```
PHASE 9.
- executor/run-test.js: step ladder: exact locator -> fuzzy accessible-name match -> healer (fast tier) -> operator for intent-only steps (observe->act loop, step budget, escalate fast->smart after N failures). Fresh context per test; login preconditions reuse the authenticated context.
- Evidence on failure: step index, error, screenshot, url, console errors, trimmed DOM. Store test_results with heals.
- Convert successful operator ref-actions into semantic locators and save them.
- Concurrency (default 2), per-test timeout, global action budget.
- Replay mode: POST /api/runs {replay_of} reruns saved tests with zero planner calls.
- Emit test_start/test_pass/test_fail/heal events.
ACCEPTANCE: on a real site Phage plans, runs, heals at least one deliberately perturbed locator, and a replay makes 0 planner calls (verify in llm_calls). npm test green.
```

## Phase 10 – Triage, findings, reports, labelling
```
PHASE 10.
- triage/triage.js: failed tests rerun twice; pass on rerun => flaky; else `triage` role (temperature 0) returns {verdict, severity, confidence, explanation}. Merge with passive findings, dedupe.
- report/build.js: report.json, report.md, report.html (self-contained, same palette) stored as artifacts: summary, findings by severity, requirement coverage, test table, evidence screenshots, cost stats. Secrets always masked.
- web/report.html: findings list with labels (true_bug / false_positive / bad_test / duplicate + note) -> PATCH /api/findings/:id; download buttons.
ACCEPTANCE: a full run on a real site ends with a downloadable report; labelling updates the DB; flaky detection tested; npm test green.
```

## Phase 11 – Operate
```
PHASE 11. (30% of the score: do it properly.)
- src/ops/metrics.js: GET /metrics (Prometheus text) and GET /api/ops/summary.
- web/ops.html: runs/day, success rate, duration p50/p95, LLM calls and tokens by provider/model/key alias, cache hit rate, 429 count, provider/key health (circuit breaker state), queue length, browser memory/concurrency, errors by type, estimated cost saved vs a smart-tier-only baseline.
- src/ops/diagnostics.js: GET /api/runs/:id/diagnostics (timings per state, LLM summary, heals, errors, last events).
- Resilience: on startup mark stale `running` runs failed(interrupted); browser crash recovery; queue limit with a clear UI message; provider circuit breaker visible on the Ops page.
- Fill docs/OPERATIONS_EVIDENCE.md as you go (do not invent numbers: measure).
ACCEPTANCE: Ops page shows live data after a few runs; LLM_FAULT_RATE=0.3 still completes a run and the page shows retries/failovers; diagnostics bundle downloads.
```

## Phase 12 – Evaluation and evidence
```
PHASE 12.
- benchmarks/*.json registry (see benchmarks/README.md); src/eval/evaluate.js (`npm run eval -- --bench <name> --repeat N --experiment <name>`): run Phage on the benchmark site (credentials entered at start, memory only), match findings to planted/known issues (matched_bug_id), compute metrics in BASEPLAN section 12, write eval.json + eval.md, store in runs.summary and experiments.
- Ablation flags: --no-skills, --no-heal, --single-model, --no-passive, --replay, --baseline (all smart tier, cache off).
- Aggregate script producing a markdown comparison table.
- Complete the baseline-vs-optimised table in docs/OPERATIONS_EVIDENCE.md with measured numbers.
ACCEPTANCE: eval runs on at least one real benchmark and prints/stores all metrics; ablation flags recorded in runs.config.
```

## Phase 13 – Optional: more spec formats and dataset export
```
PHASE 13. Only if time remains (see docs/CHALLENGE.md cut order).
- Spec parsers: pdf (pdfjs-dist or pdf-parse), docx (mammoth), OpenAPI json/yaml (js-yaml), csv/xlsx test sheets, images via the vision tier.
- src/export/dataset.js (`npm run export:dataset`): consented runs only; JSONL for trajectories, planner, triage, healer; second-pass redaction; split by site; DATASET_CARD.md. Test proves non-consented runs and credential values never appear.
ACCEPTANCE: unit tests per format with LLM_MOCK; export test passes.
```

## Phase 14 – Polish and submission
```
PHASE 14.
- docs/ARCHITECTURE.md with Mermaid diagrams (system, orchestrator states, LLM router/key pool, data model, deployment topology) and exported PNG/SVG.
- docs/OVERVIEW.md (problem and solution), README with screenshots, quickstart, limitations (CAPTCHA, canvas-heavy apps, free-tier limits).
- Repo hygiene: scan git history for secrets, LICENSE, .env ignored, remove dead code.
- Error handling polish: unreachable URL, TLS errors, bot-blocked sites, missing keys (UI banner), all providers rate-limited (UI shows waiting).
- Submission checklist in docs/CHALLENGE.md all ticked; write the video script (Design -> Build -> Operate).
ACCEPTANCE: fresh clone follows README successfully; npm test green; checklist complete.
```
