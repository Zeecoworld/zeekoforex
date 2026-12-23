-- Mandate rule-set VERSIONS (2026-12-17).
-- Run AFTER 20261217000000_mandate_rule_sets.sql and
-- 20261217000001_remove_legacy_strategies.sql.
--
-- Problem: 20261217000000 created a unique index allowing only ONE mandate
-- rule set per pair per user, forever. Once that rule set was backtested it
-- was spent (one-shot final exam), yet the entry fixes (USD 2 risk, Model A
-- gates relaxed, Model B H1 agreement + confluence) could never be judged:
-- creating the fresh rule set was refused with "already exists".
--
-- Fix: mandate rule sets are versioned per pair. Old versions stay frozen
-- as history (never edited, never deleted, never re-backtested); a new
-- version is a NEW frozen rule set that gets its own single backtest.
-- Nothing is re-rolled: each version is still backtested exactly once
-- (ct_backtest_requires_rules is unchanged and keys on rule_set_id).

-- Version number, per (user, pair) for mandate rows. Existing mandate rows
-- become v1; legacy study rows also default to 1 (they are history and the
-- version is not used for them).
alter table public.ct_rule_sets
  add column if not exists version integer not null default 1
    check (version >= 1);

-- Replace "one mandate rule set per pair" with "one row per version".
drop index if exists public.idx_ct_rule_sets_mandate_one_per_pair;

create unique index if not exists idx_ct_rule_sets_mandate_pair_version
  on public.ct_rule_sets (user_id, symbol, version)
  where kind = 'mandate';

-- Assign the next version server-side on insert, so the browser (and even
-- the Netlify function) can never pick, reuse or skip a version number.
-- The advisory lock serialises concurrent creates for the same user+pair,
-- so two simultaneous clicks produce v(n+1) and v(n+2), never a clash.
create or replace function public.ct_mandate_rule_set_version()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.kind = 'mandate' then
    perform pg_advisory_xact_lock(hashtext(new.user_id::text || ':' || new.symbol));
    select coalesce(max(r.version), 0) + 1
      into new.version
      from public.ct_rule_sets r
     where r.user_id = new.user_id
       and r.symbol = new.symbol
       and r.kind = 'mandate';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_ct_mandate_rule_set_version on public.ct_rule_sets;
create trigger trg_ct_mandate_rule_set_version
  before insert on public.ct_rule_sets
  for each row execute function public.ct_mandate_rule_set_version();


-- ---------------------------------------------------------------------
-- Clearing spent versions out of sight (Isaac, 2026-12-17: he does not
-- want to see the old FAIL rule sets again). Archiving HIDES a spent
-- version; it does not delete it. The row and its backtest job stay in
-- the database as the audit record of what was tested and failed, so a
-- cleared FAIL can never quietly come back as a fresh idea. The UI
-- filters archived_at is null, and only spent FAIL versions with no
-- strategy built on them can be archived (enforced server-side in
-- archive-mandate-rule-sets.mts).
-- ---------------------------------------------------------------------
alter table public.ct_rule_sets
  add column if not exists archived_at timestamptz;

-- The service role (Netlify functions) may archive; authenticated users
-- still cannot update or delete rule sets directly.
grant update on public.ct_rule_sets to service_role;

-- Frozen means frozen — with exactly one exception: setting archived_at
-- from null to a timestamp, changing nothing else. Deletes still raise.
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
  raise exception 'Pipeline: rules are frozen once written. Write a new Model A/B rule-set version instead (spent FAIL versions can be archived/cleared, never edited or deleted).';
end;
$$;

-- An archived version is out of the pipeline for good: no backtest, even
-- if it somehow was never backtested before archiving.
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
  ) then
    raise exception 'Pipeline: a backtest needs Model A/B mandate rules that have not been cleared/archived. Write a new version in Research pipeline first.';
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
