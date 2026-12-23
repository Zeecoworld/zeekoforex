-- Mandate Model A/B rule sets: created directly from Isaac's mandate, with
-- NO study gate. The mandate itself is the hypothesis; the mandate backtest
-- is the judge. Run after 20261107000000_research_pipeline.sql.
--
-- Reuses ct_rule_sets / ct_backtest_jobs so the existing gates keep working:
--  * ct_backtest_requires_rules only checks the rule set exists + one-shot,
--    so a mandate rule set can be backtested once, exactly like a study one.
--  * ct_rule_set_verdict reads result->>'verdict', so the mandate job must
--    store verdict 'PASS'/'FAIL' (from worthDemo) at the top level.
--  * ct_strategy_pipeline_gate copies symbol/timeframe/parameters from the
--    rule set and requires a PASS verdict, so a mandate strategy can only
--    be switched on after its mandate backtest passes.
-- The backtest-background function branches on kind='mandate' and skips the
-- study-CANDIDATE check for those rows.

-- study_id is now nullable: mandate rule sets have no study.
alter table public.ct_rule_sets alter column study_id drop not null;

-- kind distinguishes the two paths; existing rows are study rule sets.
alter table public.ct_rule_sets
  add column if not exists kind text not null default 'study'
    check (kind in ('study', 'mandate'));

-- Allow the mandate hypothesis. Drop whatever check constraint exists on the
-- hypothesis column first (name varies by project), then re-add it wider.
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
  check (hypothesis in ('trend_pullback', 'mean_reversion', 'breakout', 'model_ab'));

-- One mandate rule set per pair per user (the mandate is one strategy per
-- pair; a new idea means a new pair, not a re-roll of the same rules).
-- NULL study_ids are distinct under unique(), so study rows are unaffected.
create unique index if not exists idx_ct_rule_sets_mandate_one_per_pair
  on public.ct_rule_sets (user_id, symbol)
  where kind = 'mandate';

notify pgrst, 'reload schema';
