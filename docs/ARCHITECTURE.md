# Phage – System Architecture

Phage is a deterministic-first AI QA engineer designed around three engineering constraints:
1. **Minimize LLM spend and latency:** Parse structured specs without LLMs, explore DOM/ARIA trees deterministically, resolve locators by exact and fuzzy semantic match before calling a healer, cache prompt responses by `sha256` in Postgres, and replay saved suites with `0` planner calls.
2. **Never leak credentials or secrets:** Passwords entered via `ask_user` stay in an in-memory per-run vault (`src/browser/vault.js`) and appear in prompts, logs, SSE events, and database rows only as `{{cred.<role>.<field>}}` placeholders. Every persistence and log sink passes through `redact()`.
3. **Operate safely on public infrastructure:** Protect endpoints with `ACCESS_PASSCODE`, per-IP rate limiting, DNS-rechecking SSRF guards, authorization confirmation, destructive-action confirmations, queue depth caps, provider circuit breakers, and Prometheus + Ops diagnostics.

---

## 1. System Architecture

![System Architecture](diagrams/system-architecture.png) · [SVG](diagrams/system-architecture.svg)

```mermaid
flowchart LR
  UI["Web UI (vanilla HTML/CSS/JS)<br/>index · run · history · report · ops"] -->|REST + Multipart| API["Express API + Security<br/>passcode · ratelimit · ssrf"]
  API -->|SSE /events?since=seq| UI
  API -->|Enqueue| Q["In-Process Run Queue<br/>MAX_CONCURRENT_RUNS · MAX_QUEUE_SIZE"]
  Q --> ORCH["Orchestrator State Machine<br/>src/orchestrator/run.js"]

  ORCH --> SPEC["Spec Ingestion<br/>gherkin · md · pdf · docx · openapi · csv/xlsx · image"]
  ORCH --> EXP["Explorer & Auth<br/>BFS crawl · login-detect · ask_user"]
  ORCH --> PLAN["Planner<br/>Zod TestSuite · dedupe · cap"]
  ORCH --> EXEC["Executor & Healer<br/>exact → fuzzy → healer → operator"]
  ORCH --> TRI["Triage & Reports<br/>2x flaky rerun · verdict · MD/HTML/JSON"]

  EXP & EXEC --> PW["Playwright Chromium<br/>ARIA snapshot · Action interpreter · passive detectors"]
  PW --> VAULT["In-Memory Credential Vault<br/>{{cred.role.field}} substitution"]

  SPEC & EXP & PLAN & EXEC & TRI -->|role + prompt + skills| LLM["LLM Router<br/>src/llm/router.js"]
  ORCH & API & LLM -->|redact| DB[("Neon Postgres<br/>13 tables + schema_migrations")]
  ORCH --> ART[("Local Artifacts<br/>screenshots · traces · reports")]
  API --> OPS["Operate & Eval<br/>/metrics · /api/ops/summary · /diagnostics"]
```

---

## 2. Orchestrator State Machine

![Orchestrator State Machine](diagrams/orchestrator-states.png) · [SVG](diagrams/orchestrator-states.svg)

```mermaid
stateDiagram-v2
  [*] --> QUEUED
  QUEUED --> INTAKE : dequeued
  INTAKE --> AUTH : login wall / credentials needed
  INTAKE --> EXPLORE : public target or explore_only
  INTAKE --> EXECUTE : replay_of (0 planner calls)
  AUTH --> WAITING_USER : ask_user(credentials / confirm)
  WAITING_USER --> AUTH : POST /api/runs/:id/answer
  WAITING_USER --> EXPLORE : answered / continue unauthenticated
  WAITING_USER --> EXECUTE : confirm destructive action
  AUTH --> EXPLORE : session authenticated
  EXPLORE --> PLAN : full / exploratory_nospec
  EXPLORE --> REPORT : explore_only
  PLAN --> EXECUTE : test_cases persisted
  EXECUTE --> TRIAGE : suite finished
  TRIAGE --> REPORT : flaky reruns + verdicts merged
  REPORT --> DONE : JSON/MD/HTML artifacts built

  QUEUED --> CANCELLED : POST /cancel
  INTAKE --> CANCELLED : POST /cancel
  EXPLORE --> CANCELLED : POST /cancel
  PLAN --> CANCELLED : POST /cancel
  EXECUTE --> CANCELLED : POST /cancel
  WAITING_USER --> CANCELLED : POST /cancel

  INTAKE --> FAILED : unreachable / TLS / budget / crash
  EXPLORE --> FAILED : fatal error
  PLAN --> FAILED : fatal error
  EXECUTE --> FAILED : fatal error
  TRIAGE --> FAILED : fatal error
  REPORT --> FAILED : fatal error
```

---

## 3. LLM Router, Key Pool & Fallback Flow

![LLM Router and Key Pool](diagrams/llm-router.png) · [SVG](diagrams/llm-router.svg)

```mermaid
flowchart TD
  CALL["complete({ runId, role, system, user, schema, skills, images })"] --> SKILLS["Select relevant skills<br/>skills/*.md frontmatter"]
  SKILLS --> HASH["Compute SHA-256 cache key"]
  HASH --> CACHE{"llm_cache hit<br/>(skipCache=false)?"}
  CACHE -- Yes --> TELEM["Persist redacted llm_calls<br/>+ emit llm_call event"]
  CACHE -- No --> MOCK{"LLM_MOCK=1?"}
  MOCK -- Yes --> FIX["Load tests/fixtures/llm/&lt;role&gt;.json<br/>+ Zod validate"] --> TELEM
  MOCK -- No --> BUDGET["Check run budget<br/>RUN_LLM_CALL_BUDGET · RUN_TOKEN_BUDGET"]
  BUDGET --> TIER["Resolve tier from config/llm.json<br/>fast | smart | vision"]
  TIER --> BREAKER{"Provider circuit<br/>breaker open?"}
  BREAKER -- Yes --> NEXT["Try next candidate/provider"]
  BREAKER -- No --> KEY["Acquire key from KeyPool<br/>round-robin + RPM token bucket"]
  KEY -- Cooldown / None --> NEXT
  KEY -- Acquired --> INVOKE["OpenAI SDK request<br/>(NVIDIA / OpenRouter / Groq)"]
  INVOKE -- 429 / 401 / 5xx --> FAIL["Mark key cooldown (Retry-After)<br/>+ record circuit failure"] --> NEXT
  INVOKE -- 200 OK --> ZOD{"Strip fences +<br/>Zod validate?"}
  ZOD -- Invalid --> REPAIR["Single JSON repair retry"]
  REPAIR -- Still invalid --> ESC{"fast tier &<br/>escalate enabled?"}
  ESC -- Yes --> TIER_UP["Escalate to smart tier"] --> TIER
  ESC -- No --> NEXT
  ZOD -- Valid --> STORE["Write llm_cache + record budget"] --> TELEM
  NEXT -- All exhausted --> ERR["Emit RATE_LIMITED if cooling down<br/>& throw redacted error"]
```

---

## 4. Data Model (Neon Postgres)

![Data Model](diagrams/data-model.png) · [SVG](diagrams/data-model.svg)

```mermaid
erDiagram
  projects ||--o{ runs : "organizes"
  experiments ||--o{ runs : "groups ablations"
  runs ||--o| runs : "replay_of"
  runs ||--o{ specs : "ingests"
  runs ||--o{ site_pages : "crawls"
  runs ||--o{ test_cases : "plans"
  runs ||--o{ artifacts : "stores"
  runs ||--o{ findings : "reports"
  runs ||--o{ agent_events : "streams"
  runs ||--o{ llm_calls : "records telemetry"
  test_cases ||--o{ test_results : "executes"
  test_results ||--o{ findings : "triages"
  artifacts ||--o{ test_results : "failure screenshot"

  runs {
    uuid id PK
    text url
    text mode
    text status
    boolean authorization_confirmed
    boolean consent_training
    boolean allow_destructive
    jsonb config
    jsonb summary
    uuid replay_of FK
  }
  specs {
    uuid id PK
    uuid run_id FK
    text format
    text filename
    jsonb requirements
  }
  site_pages {
    uuid id PK
    uuid run_id FK
    text url
    int depth
    boolean requires_auth
    text aria_snapshot
  }
  test_cases {
    uuid id PK
    uuid run_id FK
    text local_id
    text requirement_id
    jsonb steps
    text origin
  }
  test_results {
    uuid id PK
    uuid test_case_id FK
    int attempt
    text status
    int heals
    jsonb evidence
  }
  findings {
    uuid id PK
    uuid run_id FK
    text kind
    text severity
    text matched_bug_id
    text human_label
  }
  agent_events {
    bigserial id PK
    uuid run_id FK
    int seq
    text type
    text role
    jsonb payload
  }
  llm_calls {
    uuid id PK
    uuid run_id FK
    text role
    text tier
    text provider
    text key_alias
    boolean cache_hit
    boolean ok
  }
  llm_cache {
    text hash PK
    jsonb response
    int hits
  }
```

---

## 5. Deployment Topology

![Deployment Topology](diagrams/deployment-topology.png) · [SVG](diagrams/deployment-topology.svg)

```mermaid
flowchart LR
  USER["Operator / Judge Browser"] -->|HTTPS + ACCESS_PASSCODE<br/>phage_session HMAC cookie| HOST["Container Host / Infriqa<br/>Docker: mcr.microsoft.com/playwright:v1.65.2-noble"]

  subgraph HOST["Phage Container (Port 8080)"]
    EXP["Express Server + Helmet<br/>/healthz · /metrics · /api/* · web/"]
    CHR["Headless Chromium<br/>1366x768 · per-role contexts<br/>SSRF route interception"]
    VOL[("Persistent Volume<br/>ARTIFACTS_DIR (/app/data/artifacts)")]
    EXP --> CHR
    EXP --> VOL
  end

  EXP -->|TLS / pg Pool| NEON[("Neon Postgres<br/>runs · events · llm_calls · cache")]
  EXP -->|OpenAI SDK HTTPS<br/>KeyPool + Circuit Breaker| PROV["LLM Providers<br/>NVIDIA NIM · OpenRouter · Groq"]
  CHR -->|Same-Origin HTTP/S<br/>SSRF-validated| TARGET["Target Web Application"]
```
