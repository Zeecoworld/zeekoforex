-- Pattern studies: the "study history" step that runs BEFORE strategy rules are written.
-- One row per (pair, timeframe) run; result holds one entry per hypothesis tested.

create table public.ct_pattern_studies (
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

create index idx_ct_pattern_studies_user_created on public.ct_pattern_studies (user_id, created_at desc);

create trigger trg_ct_pattern_studies_updated_at
  before update on public.ct_pattern_studies
  for each row execute function public.ct_set_updated_at();

alter table public.ct_pattern_studies enable row level security;

create policy "Users can read own pattern studies"
  on public.ct_pattern_studies for select to authenticated
  using ((select auth.uid()) = user_id);

create policy "Users can queue own pattern studies"
  on public.ct_pattern_studies for insert to authenticated
  with check ((select auth.uid()) = user_id and status = 'queued' and progress = 0 and result is null and error is null);

grant select, insert on public.ct_pattern_studies to authenticated;
grant select, insert, update, delete on public.ct_pattern_studies to service_role;

notify pgrst, 'reload schema';
