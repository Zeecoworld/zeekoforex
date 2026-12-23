-- =====================================================================
-- Remove the legacy strategies (2026-12-17): Model A/B is the ONLY engine.
-- The EMA/RSI pullback, mean-reversion, breakout and smoke-test paths are
-- gone from the code; this migration removes their traces from the database
-- gates so no screen or script can recreate them through the back door.
-- Run AFTER 20261217000000_mandate_rule_sets.sql.
--
--  * ct_strategy_pipeline_gate: the smoke-test carve-out is gone. Every
--    strategy must be built from a backtested rule set, and switching one
--    on requires a PASS mandate backtest.
--  * ct_backtest_requires_rules / ct_rule_sets_frozen: messages no longer
--    point at the removed study step.
--  * ct_pattern_studies is left in place (applied history; dropping it
--    would destroy research records) but nothing reads or writes it any
--    more. The hypothesis check constraint still lists the legacy values
--    only because old rows may exist; no code creates them.
-- =====================================================================

comment on table public.ct_pattern_studies is
  'ORPHANED 2026-12-17: the pattern-study step was removed with the legacy strategies. No code reads or writes this table any more; kept as applied history.';

create or replace function public.ct_rule_sets_frozen()
returns trigger
language plpgsql
as $$
begin
  raise exception 'Pipeline: rules are frozen once written. Write a new Model A/B rule set instead.';
end;
$$;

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
    raise exception 'Pipeline: a backtest needs Model A/B mandate rules. Write them in Research pipeline first.';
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
      raise exception 'Pipeline: strategies are built from backtested Model A/B rules. Create them from Research pipeline.';
    end if;
    select * into rs from public.ct_rule_sets where id = new.rule_set_id and user_id = new.user_id;
    if not found then
      raise exception 'Pipeline: those rules were not found.';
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
