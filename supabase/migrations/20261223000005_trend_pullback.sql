-- Trend pullback joins as the third strategy (2026-12-23).
-- Run AFTER 20261218000004_discovery.sql (and after
-- 20261217000003_two_strategies.sql). Safe to run once on a DB that
-- already has the earlier migrations: the hypothesis check is dropped
-- and recreated idempotently, and both functions are CREATE OR REPLACE.
--
-- Isaac asked for a third strategy so discovery could search it:
--   trend_pullback  (EMA trend aligned on D1+H4, pullback to the H1
--                    EMA, M15 confirmation close back in trend direction)
-- London breakout stays DEAD (failed every backtest and discovery run);
-- it is NOT revived, tweaked, or removed here. Range mean reversion is
-- untouched, including the passing AUDUSD rule (ADX max 30,
-- Bollinger(30,2.5), RSI(10) high 75).
--
-- No other schema change is needed: the strategy is stored as a
-- free-text hypothesis + JSONB parameters, so no new tables or columns.
-- No new env vars.

-- Allow the 3 strategy hypotheses (keep model_ab for history rows, and
-- the legacy 'trend_pullback'/'mean_reversion'/'breakout' values the
-- 20261217000003 check already allowed — 'trend_pullback' was already
-- in that list; this recreate keeps it explicit alongside the two
-- functions below, which are the gates that actually enumerated only
-- the 2 strategies).
do $$
declare
  c record;
begin
  for c in
    select conname from pg_constraint
    where conrelid = 'public.ct_rule_sets'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) like '%hypothesis%'
  loop
    execute format('alter table public.ct_rule_sets drop constraint %I', c.conname);
  end loop;
end $$;

alter table public.ct_rule_sets
  add constraint ct_rule_sets_hypothesis_check
  check (hypothesis in ('trend_pullback', 'mean_reversion', 'breakout', 'model_ab', 'london_breakout', 'range_mean_reversion'));

-- A backtest needs current strategy rules (now 3 strategies).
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

  if rs_id is null or not exists (
    select 1 from public.ct_rule_sets r
    where r.id = rs_id and r.user_id = new.user_id and r.archived_at is null
      and r.hypothesis in ('london_breakout', 'range_mean_reversion', 'trend_pullback')
  ) then
    raise exception 'Pipeline: a backtest needs current strategy rules (London breakout, range mean reversion or trend pullback) that have not been cleared/archived. Model A/B is retired.';
  end if;

  if exists (
    select 1 from public.ct_backtest_jobs j
    where j.user_id = new.user_id and j.params ->> 'ruleSetId' = rs_id::text and j.status <> 'error'
  ) then
    raise exception 'Pipeline: these rules were already backtested. The final exam can only be taken once per rule-set version.';
  end if;

  return new;
end;
$$;

notify pgrst, 'reload schema';

-- Strategy gate: only current-strategy rule sets can become strategies.
create or replace function public.ct_strategy_pipeline_gate()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  rs public.ct_rule_sets%rowtype;
begin
  if tg_op = 'INSERT' then
    if new.rule_set_id is null then
      raise exception 'Pipeline: strategies are built from backtested strategy rules. Create them from Research pipeline.';
    end if;
    select * into rs from public.ct_rule_sets where id = new.rule_set_id and user_id = new.user_id;
    if not found then
      raise exception 'Pipeline: those rules were not found.';
    end if;
    if rs.hypothesis not in ('london_breakout', 'range_mean_reversion', 'trend_pullback') then
      raise exception 'Pipeline: Model A/B is retired. Build from London breakout, range mean reversion or trend pullback rules.';
    end if;
    if public.ct_rule_set_verdict(rs.id, rs.user_id) is distinct from 'PASS' then
      raise exception 'Pipeline: these rules have not passed the mandate backtest, so they cannot be traded.';
    end if;
    new.symbol := rs.symbol;
    new.timeframe := rs.timeframe;
    new.parameters := rs.parameters;
    new.is_running := false;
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
      raise exception 'Pipeline: this strategy cannot be switched on because its rules have no passing mandate backtest.';
    end if;
  end if;

  return new;
end;
$$;

notify pgrst, 'reload schema';
