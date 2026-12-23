-- Measured spreads: one reading per pair every ~5 minutes while the market is open.
-- Written by the sample-spreads / spread-now functions (service role). Studies use the 90th percentile.

create table public.ct_spread_samples (
  id           bigint generated always as identity primary key,
  user_id      uuid not null references auth.users (id) on delete cascade,
  environment  text not null check (environment in ('demo', 'live')),
  symbol       text not null,
  spread_pips  numeric(10, 3) not null check (spread_pips >= 0),
  observations smallint not null default 1,
  sampled_at   timestamptz not null default now()
);

create index idx_ct_spread_samples_lookup on public.ct_spread_samples (user_id, environment, symbol, sampled_at desc);

alter table public.ct_spread_samples enable row level security;

create policy "Users can read own spread samples"
  on public.ct_spread_samples for select to authenticated
  using ((select auth.uid()) = user_id);

grant select on public.ct_spread_samples to authenticated;
grant select, insert, delete on public.ct_spread_samples to service_role;

-- Summary per symbol (RLS applies when called from the browser, because this is SECURITY INVOKER).
create or replace function public.ct_spread_summary(p_user uuid, p_env text default null, p_days int default 30)
returns table (
  symbol       text,
  environment  text,
  samples      bigint,
  first_at     timestamptz,
  last_at      timestamptz,
  median_pips  numeric,
  p90_pips     numeric,
  max_pips     numeric
)
language sql
stable
as $$
  select s.symbol,
         s.environment,
         count(*)                                                        as samples,
         min(s.sampled_at)                                               as first_at,
         max(s.sampled_at)                                               as last_at,
         (percentile_cont(0.5) within group (order by s.spread_pips))::numeric as median_pips,
         (percentile_cont(0.9) within group (order by s.spread_pips))::numeric as p90_pips,
         max(s.spread_pips)                                              as max_pips
  from public.ct_spread_samples s
  where s.user_id = p_user
    and (p_env is null or s.environment = p_env)
    and s.sampled_at >= now() - make_interval(days => p_days)
  group by s.symbol, s.environment
$$;

grant execute on function public.ct_spread_summary(uuid, text, int) to authenticated, service_role;

notify pgrst, 'reload schema';
