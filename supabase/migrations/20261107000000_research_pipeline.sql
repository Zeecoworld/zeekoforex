-- =====================================================================
-- Research pipeline gates:  STUDY -> RULES -> BACKTEST -> DEMO -> LIVE (small)
-- Run AFTER 20261106000000_pattern_studies.sql.
-- The rules below live in the database so they hold no matter which screen or script touches the data.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 2. RULES: frozen once written. Created only by the create-rule-set function (service role),
--    which checks the study passed. The user has read access only.
-- ---------------------------------------------------------------------
create table public.ct_rule_sets (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users (id) on delete cascade,
  study_id    uuid not null references public.ct_pattern_studies (id) on delete restrict,
  hypothesis  text not null check (hypothesis in ('trend_pullback', 'mean_reversion', 'breakout')),
  symbol      text not null,
  timeframe   text not null check (timeframe in ('M1', 'M5', 'M15', 'M30', 'H1', 'H4', 'D1')),
  reason      text not null check (char_length(reason) between 40 and 1000),
  parameters  jsonb not null,
  spread_pips numeric(6, 2) not null check (spread_pips >= 0),
  created_at  timestamptz not null default now(),
  unique (study_id, hypothesis)
);

create index idx_ct_rule_sets_user on public.ct_rule_sets (user_id, created_at desc);

alter table public.ct_rule_sets enable row level security;

create policy "Users can read own rule sets"
  on public.ct_rule_sets for select to authenticated
  using ((select auth.uid()) = user_id);

grant select on public.ct_rule_sets to authenticated;
grant select, insert on public.ct_rule_sets to service_role;

-- Rules are never edited or deleted: changing rules after seeing results is how backtests get fitted to the past.
create or replace function public.ct_rule_sets_frozen()
returns trigger
language plpgsql
as $$
begin
  raise exception 'Pipeline: rules are frozen once written. Run a new study to write new rules.';
end;
$$;

create trigger trg_ct_rule_sets_frozen
  before update or delete on public.ct_rule_sets
  for each row execute function public.ct_rule_sets_frozen();

-- ---------------------------------------------------------------------
-- 3. BACKTEST: only for a rule set you own, and only ONCE per rule set (the final exam can't be re-rolled).
--    A failed/crashed job (status = 'error') does not count, so infrastructure failures can be retried.
-- ---------------------------------------------------------------------
create or replace function public.ct_backtest_requires_rules()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  rs_id uuid;
begin
  begin
    rs_id := (new.params ->> 'ruleSetId')::uuid;
  exception when others then
    rs_id := null;
  end;

  if rs_id is null or not exists (select 1 from public.ct_rule_sets r where r.id = rs_id and r.user_id = new.user_id) then
    raise exception 'Pipeline: a backtest needs rules written from a passed study. Study the pair first, then write the rules.';
  end if;

  if exists (
    select 1 from public.ct_backtest_jobs j
    where j.user_id = new.user_id and j.params ->> 'ruleSetId' = rs_id::text and j.status <> 'error'
  ) then
    raise exception 'Pipeline: these rules were already backtested. The final exam can only be taken once per rule set.';
  end if;

  return new;
end;
$$;

create trigger trg_ct_backtest_requires_rules
  before insert on public.ct_backtest_jobs
  for each row execute function public.ct_backtest_requires_rules();

-- ---------------------------------------------------------------------
-- 4. DEMO: a strategy can only be created from, and switched on with, rules whose latest backtest verdict is PASS.
--    The rules (symbol, timeframe, parameters) are copied from the rule set and then frozen.
-- ---------------------------------------------------------------------
alter table public.ct_strategy_configs
  add column if not exists rule_set_id uuid references public.ct_rule_sets (id) on delete set null;

create or replace function public.ct_rule_set_verdict(p_rule_set uuid, p_user uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select j.result ->> 'verdict'
  from public.ct_backtest_jobs j
  where j.user_id = p_user and j.status = 'done' and j.params ->> 'ruleSetId' = p_rule_set::text
  order by j.created_at desc
  limit 1
$$;

create or replace function public.ct_strategy_pipeline_gate()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  rs public.ct_rule_sets%rowtype;
  is_smoke boolean;
begin
  is_smoke := coalesce(new.parameters ->> 'mode', '') = 'smoke_test';

  if tg_op = 'INSERT' then
    if is_smoke then
      return new;  -- order-plumbing test: demo only (the bot refuses it on a live account)
    end if;
    if new.rule_set_id is null then
      raise exception 'Pipeline: strategies are built from backtested rules (study -> rules -> backtest). Create it from Research pipeline.';
    end if;
    select * into rs from public.ct_rule_sets where id = new.rule_set_id and user_id = new.user_id;
    if not found then
      raise exception 'Pipeline: those rules were not found.';
    end if;
    if public.ct_rule_set_verdict(rs.id, rs.user_id) is distinct from 'PASS' then
      raise exception 'Pipeline: these rules have not passed the backtest, so they cannot be traded.';
    end if;
    new.symbol := rs.symbol;
    new.timeframe := rs.timeframe;
    new.parameters := rs.parameters;
    new.is_running := false;
    return new;
  end if;

  -- UPDATE. Judge "smoke test" by the OLD row, so a real strategy can't be relabelled to dodge the gate,
  -- and a smoke test can't be turned into a real strategy without going through the pipeline.
  if coalesce(old.parameters ->> 'mode', '') = 'smoke_test' then
    if not is_smoke then
      raise exception 'Pipeline: a smoke test cannot be turned into a real strategy. Build one from backtested rules.';
    end if;
    return new;
  end if;

  if new.rule_set_id is distinct from old.rule_set_id
     or new.symbol is distinct from old.symbol
     or new.timeframe is distinct from old.timeframe
     or (new.parameters - 'risk_reset_after') is distinct from (old.parameters - 'risk_reset_after') then
    raise exception 'Pipeline: the rules of a strategy are frozen. Build a new strategy from a new rule set instead.';
  end if;

  if new.is_running and not old.is_running then
    if new.rule_set_id is null or public.ct_rule_set_verdict(new.rule_set_id, new.user_id) is distinct from 'PASS' then
      raise exception 'Pipeline: this strategy cannot be switched on because its rules have no passing backtest.';
    end if;
  end if;

  return new;
end;
$$;

create trigger trg_ct_strategy_pipeline_gate
  before insert or update on public.ct_strategy_configs
  for each row execute function public.ct_strategy_pipeline_gate();

notify pgrst, 'reload schema';
