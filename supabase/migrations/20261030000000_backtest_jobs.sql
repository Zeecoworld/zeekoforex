-- Long-running backtests run in a Netlify background function and report back through this table.

-- Self-contained: also defined by the first migration, so this is safe to run even if that one lacked it.
create or replace function public.ct_set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create table public.ct_backtest_jobs (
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

create index idx_ct_backtest_jobs_user_created on public.ct_backtest_jobs (user_id, created_at desc);

create trigger trg_ct_backtest_jobs_updated_at
  before update on public.ct_backtest_jobs
  for each row execute function public.ct_set_updated_at();

alter table public.ct_backtest_jobs enable row level security;

create policy "Users can read own backtest jobs"
  on public.ct_backtest_jobs for select to authenticated
  using ((select auth.uid()) = user_id);

-- Users may only queue jobs; progress, results and errors are written by the background function (service role).
create policy "Users can queue own backtest jobs"
  on public.ct_backtest_jobs for insert to authenticated
  with check ((select auth.uid()) = user_id and status = 'queued' and progress = 0 and result is null and error is null);

-- Explicit privileges (newer Supabase projects no longer expose new tables automatically).
grant select, insert on public.ct_backtest_jobs to authenticated;
grant select, insert, update, delete on public.ct_backtest_jobs to service_role;

notify pgrst, 'reload schema';
