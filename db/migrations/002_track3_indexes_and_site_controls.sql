-- Track 3: hot-path query indexes and persisted SPA controls/links on site_pages.
create index if not exists idx_specs_run_id on specs(run_id);
create index if not exists idx_artifacts_run_id_created on artifacts(run_id, created_at);
create index if not exists idx_test_results_case_attempt on test_results(test_case_id, attempt);
create index if not exists idx_runs_created_at_desc on runs(created_at desc);
create index if not exists idx_llm_calls_created_at_desc on llm_calls(created_at desc);
create index if not exists idx_agent_events_errors_warnings
  on agent_events(type)
  where type in ('error', 'warning');

alter table site_pages
  add column if not exists controls jsonb,
  add column if not exists links jsonb;
