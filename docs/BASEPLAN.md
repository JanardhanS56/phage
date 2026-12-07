# BASEPLAN – Phage (AI QA Engineer)

Phage is a QA agent for **small-to-medium websites** (including ones behind a login). The user pastes a URL, optionally a spec, and watches Phage explore the site in a real browser, generate test cases, run them, and report bugs. Everything is stored so the agent can be evaluated and later improved or distilled into a custom model.

There is **no bundled demo app**. Phage is always pointed at a real site (the user's own vibecoded apps, friends' small sites).

---

## 1. Design principles

1. **Deterministic first, LLM second.** Crawling, passive bug detection (console errors, 4xx/5xx, broken links, a11y), assertions and test replay need no LLM. The LLM is used for understanding, planning, healing and judging only. This is the main cost and rate-limit lever.
2. **LLM output is data, never code.** Agents emit JSON actions from a fixed list, validated by zod, run by our interpreter. No `eval`, no generated scripts.
3. **Secrets never reach an LLM.** Credentials live in an in-memory vault. Prompts and logs contain placeholders like `{{cred.user.password}}`; the executor substitutes at the last moment.
4. **Cheapest model that works.** A router picks a tier (fast/smart/vision) per role, spreads load over multiple API keys and providers, falls back on errors, caches and enforces per-run budgets.
5. **Observable.** Every thought-summary, action, observation, LLM call and finding is an event: streamed live to the UI and stored in the database.
6. **Safe by default.** Stay on the allowed origin, avoid destructive actions unless the user allows them, require an "I am allowed to test this site" confirmation.
7. **Every run is training data** (when the user consents): trajectories + human verdicts.

---

## 2. Architecture

```
                        ┌─────────────── Web UI (web/) ───────────────┐
                        │ New run · Live log (SSE) · ask_user modal ·   │
                        │ Reports · Finding labels (thumbs up/down)     │
                        └───────────────▲──────────────────────────────┘
                                        │ REST + SSE
                        ┌───────────────┴──────────────┐
                        │ Server (Express) + Run queue │
                        └───────────────┬──────────────┘
                                        │ events
   ┌────────────────────────────────────▼───────────────────────────────────┐
   │ Orchestrator (state machine)                                           │
   │ INTAKE → AUTH → EXPLORE → PLAN → EXECUTE → TRIAGE → REPORT → LEARN     │
   └──┬───────────┬───────────┬───────────┬───────────┬───────────┬─────────┘
      │           │           │           │           │           │
  Spec ingest  Explorer    Planner     Executor     Triage     Reporter
  (formats →   (crawl +    (spec+map   (interpreter (rerun +    (JSON/MD/
  Requirement[]) site map)  → tests)    + healer +   judge)      HTML + DB)
      │           │           │         operator)      │
      └───────────┴───────┬───┴───────────┴────────────┘
                          │
        ┌─────────────────┼──────────────────────────────┐
        │ Browser layer   │ LLM Router         │ DB (Neon)│
        │ Playwright,     │ providers, key pool│ runs,    │
        │ ARIA snapshot,  │ tiers, cache,      │ events,  │
        │ detectors,      │ budgets, skills    │ llm_calls│
        │ vault, guards   │                    │ labels   │
        └─────────────────┴────────────────────┴──────────┘
```

---

## 3. Agent roles and model tiers

| Role | Job | Tier | LLM needed? |
|---|---|---|---|
| Spec normalizer | any spec format → `Requirement[]` | fast | only for unstructured text |
| Explorer | BFS crawl, forms, links, login detection, site map | none (heuristic) + fast summary once | mostly no |
| Planner | requirements + site map + loaded skills → `TestCase[]` | smart | yes, 1–few calls |
| Executor | run steps with deterministic locators | none | no |
| Healer | locator failed → pick element from fresh snapshot | fast | only on failure |
| Operator | high-level `intent` steps / exploratory testing, observe→act loop | smart (fast first, escalate) | yes, step-budgeted |
| Passive detectors | console/page errors, 4xx/5xx, broken links, axe-core a11y | none | no |
| Triage | classify failures: app_bug / bad_test / flaky / env_issue | smart | only for confirmed failures |
| Vision (optional) | screenshot judgement for layout issues | vision | rare, opt-in |

Replay mode: re-run a previous run's saved tests with **zero planning calls**; LLM only heals broken locators. This is the cheap regression path.

---

## 4. Browser layer

- Playwright (Chromium, headless). One context per test; separate context per role/login.
- **Observation** = compact ARIA/accessibility snapshot with ephemeral refs (`e1`, `e2`, …), URL, title, visible text excerpt, and a diff against the previous observation to save tokens. Screenshots only for evidence or the vision tier.
- **Action protocol** (the only things an agent can emit):

```
Action =
  navigate{url} | click{ref} | fill{ref,value} | select{ref,value} | check{ref,checked}
| press{key} | hover{ref} | scroll{direction} | wait{ms | forText} | back
| assert{kind: visible|not_visible|text|url|count, ...}
| ask_user{kind: credentials|otp|info|confirm, question, fields?}
| note{text} | finish{status, summary}
```
`value` may hold `{{cred.<role>.<field>}}` placeholders.

- **Persisted test steps** use semantic locators (stable across runs), never refs:

```
Locator = { by: "role|label|text|placeholder|testid", value, name? }
Step    = { action, target?: Locator, value?, expect?, intent: "human-readable purpose" }
TestCase = { id, requirementId?, title, category: "functional|negative|edge|auth|a11y|navigation",
             priority, preconditions: { role?: string }, steps: Step[] }
```
When the Operator succeeds with a ref action, the executor converts it to a semantic locator and records it, so exploratory runs become replayable tests.

- **Executor ladder** per step: (1) exact locator → (2) fuzzy accessible-name match (no LLM) → (3) Healer → (4) Operator for `intent`-only steps. Heals are counted and stored.
- **Passive detectors** run on every page load/action: `pageerror`, `console.error`, failed requests, HTTP ≥ 400 on same-origin, broken images, dead internal links, axe-core violations (critical/serious only by default), **asset 404s** (images/fonts/scripts; the hint says "check path casing on case-sensitive hosts") and a **secret scan** of same-origin JS bundles and inline scripts for API-key patterns (e.g. `gsk_`, `sk-`, `nvapi-`, `AIza`, `AKIA`, `ghp_`, JWT-style service keys, `VITE_*KEY` strings), reported **masked** (first 4 + last 2 chars) as `critical`. Findings have `kind="passive"`.

---

## 5. Credentials, auth and user interaction

- Phage detects login walls (password field, redirect to a login URL, 401/403) and sends `ask_user{kind:"credentials", role, fields:["username","password"], reason}`.
- The UI shows a modal; the answer goes to `POST /api/runs/:id/answer` and into the in-memory vault. Not persisted by default. Optional "remember this session" stores an encrypted Playwright `storageState` using `APP_SECRET` (later phase).
- Also used for: OTP/2FA codes, missing test data ("a valid coupon code?"), confirmation before destructive actions, CAPTCHA (Phage cannot solve it; ask for a test account without CAPTCHA or a pre-authenticated `storageState`).
- Run status becomes `waiting_user` until answered (timeout configurable, default 10 min).
- All logs/DB writes pass through `redact()` which strips vault values.

## 6. Safety guards

- User must tick "I own this site or have permission to test it" (stored as `authorization_confirmed`).
- Origin allowlist: default same-origin only. External links are checked with a HEAD request but never driven.
- Destructive-action guard: clicks on elements whose accessible name matches delete/remove/pay/purchase/cancel subscription/deactivate etc. require `ask_user{confirm}` unless the run has `allow_destructive=true`.
- Rate limiting: min delay between actions (default 300 ms), max pages (default 40), max actions per run, max run time.
- Respect a `max_concurrent_runs` limit (Chromium is memory hungry).
- **Public deployment hardening** (single-user, but the live URL spends your API keys and drives a browser): gate everything with `ACCESS_PASSCODE` (judges get the code in the submission text), per-IP rate limit and runs/hour cap, SSRF guard (reject non-http(s) schemes, localhost, private/link-local ranges and cloud metadata addresses; re-check after DNS resolution and redirects), `helmet` headers, no open CORS.
- Desktop viewport only (1366×768). No mobile mode.

---

## 7. Spec ingestion

Accepted: `.md`, `.txt`, pasted text, user stories, Gherkin `.feature`, `.pdf`, `.docx`, OpenAPI/Swagger `.json|.yaml` (used to derive validation rules and error behaviours), `.csv/.xlsx` test-case sheets, images/screenshots of mockups (vision tier), or **no spec** (exploratory mode: Phage infers requirements from the site; they are marked `source:"inferred"`, lower confidence).

Normalized form:
```
Requirement = { id: "R1", text, source: "spec|inferred", section?, confidence: 0-1 }
```
Structured inputs are parsed without an LLM; unstructured text is chunked and sent to the fast tier.

---

## 8. Skills (making the LLM an agent cheaply)

`skills/*.md` are short instruction packs with frontmatter (`name`, `description`, `when`). The orchestrator loads **only skills relevant to what it detected** (e.g. a login form → `login-flow`; a form with validation → `form-testing`) and injects them into the role prompt. Progressive loading keeps prompts small. Skills are versioned; the version used is stored on each LLM call.

Initial skills: `login-flow`, `form-testing`, `negative-testing`, `spa-navigation`, `assertion-writing`, `triage-guide`.

---

## 9. LLM Router (`src/llm/`)

- Providers (all OpenAI-compatible): **NVIDIA** (`https://integrate.api.nvidia.com/v1`), **OpenRouter**, **Groq**. Config in `config/llm.json`; keys in env as comma-separated lists (`NVIDIA_API_KEYS=k1,k2`).
- **Tiers**: `fast`, `smart`, `vision`; each is an ordered list of `{provider, model}` candidates.
- **Key pool**: per-key token bucket (RPM), cooldown on 429 honouring `Retry-After`, round-robin, key aliases logged (never key values).
- **Fallback chain**: next key → next candidate in tier → escalate to a higher tier on repeated invalid JSON.
- **JSON discipline**: request JSON, strip fences, parse, validate with zod, one repair retry with the error message.
- **Cache**: `sha256(role + prompt)` → response in `llm_cache` (big win for replays and repeated specs).
- **Budgets** per run: max calls, max tokens; when exceeded, degrade (skip optional steps) and tell the user in the log.
- **Mock mode** (`LLM_MOCK=1`) with fixtures so tests run offline.
- Model IDs are *configuration*. `npm run models:check` lists what each provider actually serves and flags unknown IDs. The NVIDIA model `nvidia/nemotron-3.5-super-vl-120b-a12b` appears in NVIDIA's NGC catalog; confirm it is served on the hosted API with your key before relying on it.

---

## 10. Database (Neon Postgres)

Schema in `db/migrations/001_init.sql`. Main tables: `projects`, `experiments`, `runs`, `specs`, `site_pages`, `test_cases`, `test_results`, `findings` (with human labels), `agent_events`, `llm_calls`, `llm_cache`, `artifacts`.
- Large blobs (screenshots, traces) live on disk/object storage; the DB stores references (Neon free tier is small).
- `runs.consent_training` gates what the dataset exporter may use.
- Never store credentials. `redact()` is applied before any write.

---

## 11. Web UI (`web/`, vanilla HTML/CSS/JS, no build step)

Screens:
1. **New run**: URL, spec (upload or paste, optional), notes, options (max pages, allow destructive, consent to use data for training, authorization checkbox).
2. **Live run**: left = agent log (SSE) with filter chips (Actions, Findings, LLM, Errors); right = latest screenshot, current plan/test progress, stats (calls, tokens, time). Stop button. `ask_user` appears as a modal and as a pinned message in the log.
3. **Report**: summary, findings by severity, per-requirement coverage, test table, evidence screenshots, download (JSON / Markdown / HTML), 👍/👎 labels on each finding (feeds the dataset).
4. **History**: past runs per project, re-run, replay.

Log event types: `status`, `intent` (one-line reason for next action, not raw chain-of-thought), `action`, `observation`, `test_start`, `test_pass`, `test_fail`, `finding`, `heal`, `llm_call` (collapsed: model, tokens), `ask_user`, `warning`, `error`, `done`. A heartbeat event every 15 s keeps proxies from closing the stream; clients reconnect with `?since=<seq>`.

**Visual identity**: name **Phage**. Palette ratio **pale yellow 60% / black 30% / white 10%**: yellow page background, black for header, text, borders, buttons, icons and the log console, white for cards and inputs. Defined only in `web/styles/tokens.css`. Status must not rely on colour: use icon shapes + text (✓ filled circle, ✕ crossed circle, ! triangle, spinner ring). Hover = invert (black ↔ yellow). Icons are inline SVG, 2px rounded stroke, `currentColor`. Logo: a simple bacteriophage glyph (hex head, collar, legs) in black.

---

## 12. Evaluation (no demo app)

Benchmark = a registry of real sites in `benchmarks/*.json`: `{name, url, spec_path?, roles, plantedBugs?: [{id, description, requirementId?, how}]}`. For your own apps, create a deploy/branch with **planted bugs** (e.g. wrong validation, off-by-one counter, broken filter) so detection rate is measurable. For friends' sites with no planted bugs, rely on human labels.

**Known issues** (optional `knownIssues` in a benchmark file): bugs you already know about on a real site. Each has `detectableBlackBox: yes|maybe|no`. Confirm each manually first. Detection rate is computed on `yes` + `maybe` issues; `no` issues (e.g. a memory leak that needs static analysis) are reported separately so the numbers stay honest.

Metrics (all stored per run):
- **Valid-test rate** = tests that executed without infrastructure error and are not labelled `bad_test`, divided by generated tests.
- **Bug detection rate** (planted-bug sites) = planted bugs matched by ≥1 finding / planted bugs.
- **Finding precision** = findings labelled `true_bug` / findings labelled (human feedback in UI).
- **False-positive rate**, **flaky rate**, **requirement coverage**, **page & form coverage** (explored vs known).
- **Cost/efficiency**: LLM calls, tokens, cache hit rate, heals per test, `ask_user` count (autonomy), wall time, cost estimate.

Ablations for the write-up (use `experiments` + `runs.config`): single model vs layered router; with vs without skills; with vs without passive detectors; with vs without healer; replay vs fresh plan.

---

## 13. Data and training (see `docs/DATA_AND_TRAINING.md`)

Store trajectories `(observation, action, outcome)`, planner I/O, triage inputs + human verdicts. Export JSONL from consenting runs with secrets and obvious PII removed. A Kaggle T4 (16 GB) is realistic for QLoRA on a **small** model (a few billion parameters) for narrow roles (healer/locator picker, triage classifier), not for the 120B models.

---

## 14. Deployment (Infriqa or any container host)

- 12-factor: `PORT`, `DATABASE_URL`, keys via env, `/healthz`, logs to stdout.
- `Dockerfile` based on the official Playwright image (pin the version to the installed Playwright version).
- Long-lived SSE: heartbeat + resume by `since`. Keep the run queue in-process for the MVP (`MAX_CONCURRENT_RUNS=1`).
- Persist `ARTIFACTS_DIR` on a volume or move to object storage later.
- Infriqa-specific requirements (build method, memory, volumes, env handling) are unknown until the Phase 2 deploy instructions are shared: see `docs/CHALLENGE.md` and PROGRESS "Open items". Deploy a skeleton early (Phase 3).

---

## 15. Repo layout

```
phage/
  AGENTS.md README.md package.json .env.example .gitignore Dockerfile
  config/llm.json
  db/migrations/001_init.sql
  docs/  BASEPLAN.md MASTER_PROMPT.md PROGRESS.md DATA_AND_TRAINING.md RESEARCH_LOG.md
  prompts/  planner.md operator.md healer.md triage.md spec_normalizer.md
  skills/   login-flow.md form-testing.md negative-testing.md spa-navigation.md assertion-writing.md triage-guide.md
  benchmarks/  README.md
  src/
    server/    index.js routes.js sse.js queue.js
    orchestrator/ run.js states.js events.js
    llm/       router.js providers.js keypool.js cache.js budget.js json.js skills.js
    browser/   session.js snapshot.js actions.js detectors.js guards.js vault.js
    spec/      ingest.js parsers/ normalize.js
    explorer/  crawl.js login-detect.js sitemap.js
    planner/   plan.js schema.js
    executor/  run-test.js locate.js heal.js operator.js
    triage/    triage.js
    report/    build.js templates/
    db/        pool.js repo.js migrate.js redact.js
    eval/      evaluate.js metrics.js
    export/    dataset.js
    config.js  logger.js
  web/  index.html run.html report.html history.html  styles/tokens.css styles/app.css  js/  icons/
  tests/  (unit tests; tiny HTML fixtures under tests/fixtures are test-only, never shipped as a demo)
  scripts/ models-check.js
```

---

## 16. Phases

0 Setup · 1 Database · 2 Server, events, UI shell · 3 Deploy skeleton + security + CI · 4 LLM router + skills · 5 Browser layer + detectors · 6 Spec ingestion (core formats) · 7 Explorer + auth/ask_user · 8 Planner · 9 Executor, healer, operator, replay · 10 Triage, findings, reports, labelling · 11 Operate (metrics, ops dashboard, fault injection) · 12 Evaluation + evidence · 13 Optional: extra spec formats, dataset export · 14 Polish: diagrams, README, video, submission. Schedule in `docs/CHALLENGE.md`.

---

## 17. Operate (30% of the challenge score)

- **Observability**: structured JSON logs with run id; `GET /metrics` (Prometheus text) and `GET /api/ops/summary`; `web/ops.html` Ops dashboard (runs/day, success rate, duration p50/p95, LLM calls and tokens by provider/model/key alias, cache hit rate, 429 count, provider/key health, queue length, browser memory and concurrency, errors by type, estimated cost saved vs a smart-tier-only baseline).
- **Diagnostics**: `GET /api/runs/:id/diagnostics` returns timings per state, LLM call summary, heals, errors, and the last events: one JSON bundle you can attach to an incident note.
- **Resilience**: graceful shutdown; on restart, runs left `running` are marked `failed(interrupted)`; browser crash recovery; provider circuit breaker (skip a provider after repeated faults, retry later); backpressure (queue limit, clear message in UI); `LLM_FAULT_RATE` fault injection for demos.
- **Security**: passcode gate, SSRF guard, per-IP rate limit, `helmet`, secret masking in reports, credentials never persisted, public-repo secret scan before publishing.
- **Cost**: per-run budgets, key-pool usage, baseline-vs-optimised comparison recorded in `docs/OPERATIONS_EVIDENCE.md`.
- **CI/CD**: GitHub Actions (`.github/workflows/ci.yml`): tests with `LLM_MOCK=1`, `npm audit`, Docker build; deploy step added once Infriqa's method is known.
