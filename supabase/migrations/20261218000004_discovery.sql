-- Capped auto-discovery runs (2026-12-18). Discovery SUGGESTS rules only:
-- it never writes rule sets, enables strategies or trades. Results are
-- stored here by the discovery-background Netlify function; the dashboard
-- reads the latest run per strategy.
-- Run AFTER 20261217000003_two_strategies.sql.
-- Idempotent: safe to re-run. (2026-12-18 fix: the first version failed on
-- a second run with "relation ct_discovery_runs already exists".)

create table if not exists public.ct_discovery_runs (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users (id) on delete cascade,
  status      text not null default 'queued' check (status in ('queued', 'running', 'done', 'error')),
  params      jsonb not null,
  progress    smallint not null default 0 check (progress between 0 and 100),
  result      jsonb,
  error       text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create index if not exists idx_ct_discovery_runs_user_created on public.ct_discovery_runs (user_id, created_at desc);

drop trigger if exists trg_ct_discovery_runs_updated_at on public.ct_discovery_runs;
create trigger trg_ct_discovery_runs_updated_at
  before update on public.ct_discovery_runs
  for each row execute function public.ct_set_updated_at();

alter table public.ct_discovery_runs enable row level security;

drop policy if exists "Users can read own discovery runs" on public.ct_discovery_runs;
create policy "Users can read own discovery runs"
  on public.ct_discovery_runs for select to authenticated
  using ((select auth.uid()) = user_id);

-- Users may only queue runs; progress, results and errors are written by the background function (service role).
drop policy if exists "Users can queue own discovery runs" on public.ct_discovery_runs;
create policy "Users can queue own discovery runs"
  on public.ct_discovery_runs for insert to authenticated
  with check ((select auth.uid()) = user_id and status = 'queued' and progress = 0 and result is null and error is null);

grant select, insert on public.ct_discovery_runs to authenticated;
grant select, insert, update, delete on public.ct_discovery_runs to service_role;

notify pgrst, 'reload schema';
