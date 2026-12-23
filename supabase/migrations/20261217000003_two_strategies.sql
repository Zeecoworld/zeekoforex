-- Two strategies replace Model A/B (2026-12-17).
-- Run AFTER 20261217000000, 20261217000001, 20261217000002.
--
-- Isaac: "just 2 strategies, keep it simpler" after Model A/B v1-v3 all
-- failed. The only selectable strategies are now:
--   london_breakout       (London session range breakout with retest)
--   range_mean_reversion  (Bollinger+RSI, ADX<20 only)
-- Old 'model_ab' rows stay as frozen, clearable spent history; no code
-- creates, backtests, or trades them any more.
--
-- Rule sets are versioned per (strategy, pair): EURUSD London v1 and
-- EURUSD mean-reversion v1 are independent frozen rule sets, each with
-- its own one-shot backtest. Pooled verdict is per strategy across pairs.

-- Allow the 2 strategy hypotheses (keep model_ab for history rows).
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

-- Version uniqueness moves from per-pair to per-(strategy, pair).
drop index if exists public.idx_ct_rule_sets_mandate_pair_version;

create unique index if not exists idx_ct_rule_sets_mandate_strategy_pair_version
  on public.ct_rule_sets (user_id, symbol, hypothesis, version)
  where kind = 'mandate';

-- Assign next version per (user, pair, strategy), server-side only.
create or replace function public.ct_mandate_rule_set_version()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.kind = 'mandate' then
    perform pg_advisory_xact_lock(hashtext(new.user_id::text || ':' || new.symbol || ':' || new.hypothesis));
    select coalesce(max(r.version), 0) + 1
      into new.version
      from public.ct_rule_sets r
     where r.user_id = new.user_id
       and r.symbol = new.symbol
       and r.hypothesis = new.hypothesis
       and r.kind = 'mandate';
  end if;
  return new;
end;
$$;

-- Generic frozen/backtest messages (archive exception unchanged).
create or replace function public.ct_rule_sets_frozen()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'UPDATE'
     and old.archived_at is null
     and new.archived_at is not null
     and new.id = old.id
     and new.user_id = old.user_id
     and new.study_id is not distinct from old.study_id
     and new.kind = old.kind
     and new.version = old.version
     and new.hypothesis = old.hypothesis
     and new.symbol = old.symbol
     and new.timeframe = old.timeframe
     and new.reason = old.reason
     and new.parameters = old.parameters
     and new.spread_pips = old.spread_pips
     and new.created_at = old.created_at then
    return new;
  end if;
  raise exception 'Pipeline: rules are frozen once written. Write a new strategy rule-set version instead (spent FAIL versions can be archived/cleared, never edited or deleted).';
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

  if rs_id is null or not exists (
    select 1 from public.ct_rule_sets r
    where r.id = rs_id and r.user_id = new.user_id and r.archived_at is null
      and r.hypothesis in ('london_breakout', 'range_mean_reversion')
  ) then
    raise exception 'Pipeline: a backtest needs current strategy rules (London breakout or range mean reversion) that have not been cleared/archived. Model A/B is retired.';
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
    if rs.hypothesis not in ('london_breakout', 'range_mean_reversion') then
      raise exception 'Pipeline: Model A/B is retired. Build from London breakout or range mean reversion rules.';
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
