-- Phage initial schema (Neon / Postgres). Never edit after applied; add 002_*.sql instead.
create extension if not exists pgcrypto;

create table projects (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  base_url text not null,
  notes text,
  planted_bugs jsonb,               -- optional: [{id, description, requirementId, how}] for evaluation
  created_at timestamptz not null default now()
);

create table experiments (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  hypothesis text,
  notes text,
  created_at timestamptz not null default now()
);

create table runs (
  id uuid primary key default gen_random_uuid(),
  project_id uuid references projects(id) on delete set null,
  experiment_id uuid references experiments(id) on delete set null,
  url text not null,
  mode text not null default 'full' check (mode in ('full','explore_only','replay','exploratory_nospec')),
  status text not null default 'queued' check (status in ('queued','running','waiting_user','done','failed','cancelled')),
  authorization_confirmed boolean not null default false,
  consent_training boolean not null default false,
  allow_destructive boolean not null default false,
  agent_version text,
  config jsonb not null default '{}',     -- limits, tiers, skill versions, flags used (for ablations)
  summary jsonb,                          -- final metrics
  replay_of uuid references runs(id),
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);
create index on runs(project_id, created_at desc);

create table specs (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references runs(id) on delete cascade,
  format text not null,                   -- md|txt|pdf|docx|openapi|gherkin|csv|image|none|pasted
  filename text,
  raw_text text,
  requirements jsonb not null default '[]'
);

create table site_pages (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references runs(id) on delete cascade,
  url text not null,
  title text,
  depth int not null default 0,
  requires_auth boolean not null default false,
  aria_snapshot text,
  forms jsonb,
  unique (run_id, url)
);

create table test_cases (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references runs(id) on delete cascade,
  local_id text not null,                 -- T1, T2 ...
  requirement_id text,
  title text not null,
  category text,
  priority text,
  preconditions jsonb,
  steps jsonb not null,
  origin text not null check (origin in ('planner','operator','replay')),
  model text,
  prompt_version text,
  created_at timestamptz not null default now(),
  unique (run_id, local_id)
);

create table artifacts (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references runs(id) on delete cascade,
  kind text not null check (kind in ('screenshot','trace','report_json','report_md','report_html','video')),
  storage text not null default 'local',
  path text not null,
  bytes bigint,
  created_at timestamptz not null default now()
);

create table test_results (
  id uuid primary key default gen_random_uuid(),
  test_case_id uuid not null references test_cases(id) on delete cascade,
  attempt int not null default 1,
  status text not null check (status in ('pass','fail','error','skipped')),
  duration_ms int,
  failed_step int,
  error text,
  heals int not null default 0,
  evidence jsonb,                          -- url, title, console errors, trimmed DOM, etc.
  screenshot_artifact_id uuid references artifacts(id),
  created_at timestamptz not null default now()
);

create table findings (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references runs(id) on delete cascade,
  test_result_id uuid references test_results(id) on delete set null,
  kind text not null check (kind in ('app_bug','bad_test','flaky','env_issue','passive')),
  detector text,                           -- e.g. console_error, http_5xx, broken_link, axe, assertion
  severity text not null default 'minor' check (severity in ('critical','major','minor','info')),
  title text not null,
  explanation text,
  requirement_id text,
  page_url text,
  confidence real,
  verdict_model text,
  matched_bug_id text,                     -- link to planted bug (evaluation)
  human_label text check (human_label in ('true_bug','false_positive','bad_test','duplicate')),
  human_note text,
  labeled_at timestamptz,
  created_at timestamptz not null default now()
);
create index on findings(run_id);

create table agent_events (
  id bigserial primary key,
  run_id uuid not null references runs(id) on delete cascade,
  seq int not null,
  ts timestamptz not null default now(),
  type text not null,                      -- status|intent|action|observation|test_start|test_pass|test_fail|finding|heal|llm_call|ask_user|warning|error|done
  role text,                               -- orchestrator|explorer|planner|executor|healer|operator|triage
  payload jsonb not null default '{}',
  unique (run_id, seq)
);

create table llm_calls (
  id uuid primary key default gen_random_uuid(),
  run_id uuid references runs(id) on delete cascade,
  role text not null,
  tier text,
  provider text,
  model text,
  key_alias text,                          -- never the key itself
  prompt_tokens int,
  completion_tokens int,
  latency_ms int,
  cache_hit boolean not null default false,
  ok boolean not null default true,
  error text,
  prompt_version text,
  skills jsonb,                            -- [{name, version}]
  request jsonb,                           -- redacted
  response jsonb,                          -- redacted
  created_at timestamptz not null default now()
);
create index on llm_calls(run_id);

create table llm_cache (
  hash text primary key,
  response jsonb not null,
  hits int not null default 0,
  created_at timestamptz not null default now()
);
