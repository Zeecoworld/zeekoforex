# Changes — mandate fixes (2026-12-16)

## Holiday no-entry guard (2026-12-23, evening)
No new entries on 24, 25 or 31 Dec or 1 Jan (Lagos date), in both
`netlify/lib/mandate.ts` (`isTradingWindow`, pending expiry, next-open)
and `netlify/lib/two-strategies.ts` (`isTradingWindowLocal`), so live
scan and backtest agree. Why: FX is closed on 25 Dec / 1 Jan at brokers
that publish holiday hours and thin with wider spreads on 24 / 31 Dec
(Pepperstone's trading-hours page warns of lower liquidity and wider
spreads and lists no FX holiday rows, so nothing else would stop the
bot), and the calendar feed maps "holiday" impact to low, so the news
blackout never catches these days. Caught the evening before the AUDUSD
demo strategy's first Christmas week: as deployed, it would have scanned
Thu 24 and Fri 25 Dec as normal weekdays. Housekeeping still closes any
open position by 21:00 Lagos; this only blocks new entries. No new env
vars, no migration. Verified: typecheck clean, `npm test` clean — 143
checks total (was 142; mandate 38 -> 39). Note: future backtests now
skip those four dates historically too, matching live; the AUDUSD PASS
already in the database is untouched.

## Third strategy: trend-pullback continuation (2026-12-23)
Trigger: Isaac asked for another strategy so he could run discovery and
write a rule for it; Muse recommended trend-pullback continuation. New
strategy `trend_pullback`: EMA trend aligned on D1 AND H4 (fast above
slow on both for long, below on both for short), price pulls back to the
H1 EMA zone (extreme within `pullbackMaxDistPips` of the EMA in the last
`pullbackLookbackBars` H1 bars, last H1 close back on the trend side),
enter on an M15 confirmation close back in trend direction. Stop beyond
the pullback extreme (+ `stopBufferPips`), target exactly 2R
(`rrTarget`, always >= 2), last entry 19:30 Lagos, flat by 21:00.
New parameters (defaults / ranges): `trendEmaFast` 20 [5,50],
`trendEmaSlow` 50 [20,50] (must exceed fast — cross-checked like
RSI high/low; max 50 is deliberate, the backtest/live scan keep only 60
D1 bars so a slower EMA could never warm up), `pullbackEmaPeriod` 20
[5,50], `pullbackMaxDistPips` 5 [0,20], `pullbackLookbackBars` 6 [2,24],
`stopBufferPips` 2 [0,6]. New diagnostics `noPullback` /
`noConfirmation`. Discovery pool: fast [10,20,30], slow [30,40,50],
pullback EMA [10,20,30], distance [2,5,10], lookback [3,6,12], buffer
[1,2,3], RR [2,2.5,3] — same capped seeded search, walk-forward +
sealed 180-day validation, suggests only; a discovered rule still needs
its one-shot backtest PASS before demo, and no survivors is valid.
Changed: `netlify/lib/two-strategies.ts` (evaluator + `emaLast` helper
+ dispatch + params), `netlify/lib/discovery.ts` (pool), `lib/pipeline.ts`
(STRATEGIES + validation), `netlify/lib/mandate-backtest.ts`
(perStrategy entry — the sim already passed h4/d1), `netlify/lib/mandate-scan.ts`
(live scan now always fetches H4/D1 for trend_pullback, not only when
intelligence is on), `netlify/functions/discovery-background.mts`,
`create-mandate-rule-set.mts`, `archive-mandate-rule-sets.mts`,
`backtest-background.mts`, `execute-strategy.mts`, `types/api.ts`,
`components/PipelinePanel.tsx` (3 strategies, 15 backtests total),
`components/StrategiesPanel.tsx`, `components/DiscoveryPanel.tsx`
("try another strategy"), `README.md`. New migration
`supabase/migrations/20261223000005_trend_pullback.sql` (run after
20261218000004_discovery.sql; updates the hypothesis check and both DB
gates to the 3 strategies — note the old check already listed
'trend_pullback' as a legacy value, the gates were the real block).
No new env vars. London breakout stays DEAD (failed every backtest and
discovery run — never revived or tweaked); range mean reversion and its
passing AUDUSD rule (ADX max 30, Bollinger(30,2.5), RSI(10) high 75)
are untouched. Risk rules unchanged (USD 2/trade, USD 1 after a loss,
USD 10 cap, USD 9,990 floor, RR >= 1:2). Tests: `npm run typecheck`
clean, `npm test` clean — 142 checks total (was 130: two-strategies
10 -> 19, discovery 9 -> 12).

## Intelligence upgrade: new version only, disabled by default (2026-12-19)
Trigger: Isaac wanted the bot "intelligent like yours" — trade management,
multi-timeframe direction, setup judgement, support/resistance, daily
summary, news surprise bias — but only from free/open sources, then added
the hard rule: buy only in an uptrend, sell only in a downtrend, never
counter-trend. New files: `netlify/lib/intelligence.ts` (pure: direction
scoring, quality score, swing levels, management, validation),
`lib/daily-summary.ts` (pure skip categorisation + day aggregation),
`netlify/functions/daily-summary.mts` (GET, authenticated, read-only),
`components/DailySummary.tsx` (Overview tab), `scripts/intelligence-selftest.ts`
(24 checks). Changed: `netlify/lib/two-strategies.ts` (StrategyOptions /
StrategyEvaluation / StrategyDiagnostics gained intelligence fields;
`intelligenceGate` + `srAdjust` in both evaluators), `netlify/lib/mandate-backtest.ts`
(H4/D1 resampled per symbol; management step bar-by-bar; exit reasons
breakevenStop / trailingStop / trendFlip / newsClose; result gains
intelligenceSkips + managementExits), `lib/pipeline.ts` (rule sets store a
validated optional `intelligence` object), `netlify/functions/create-mandate-rule-set.mts`
+ `backtest-background.mts` (pass it through), `netlify/lib/mandate-scan.ts`
(live scan fetches H4/D1 when enabled, manages labelled positions before
entries, reports `[managed:...]`), `components/PipelinePanel.tsx`
(intelligence checkbox in the rule card, INTELLIGENCE badge on rule rows,
backtest lines for intelligence skips / management exits), `lib/api.ts`
(`'daily-summary'`), `components/TradingDashboard.tsx` (DailySummary in
Overview), `package.json` (selftest in `npm test`).
Hard no-counter-trend rule: a long needs D1/H4/H1 up or at minimum not down,
a short the reverse; ANY scored timeframe against the trade rejects the setup
(flat is neutral, not disagreement), recorded as "counter-trend" in the daily
summary; early close when H4 AND D1 both flip against an open position (H1
alone is noise). Honest consequence for mean reversion: its entries fade a
short-term move, so a sharp move to the band edge can read as a trend and
block the entry — if the upgraded backtest fails on sample size, that is the
rule working as specified. Trade management: breakeven at +1R, trailing from
+1.5R (10p behind best favourable, never widens, never worse than breakeven),
close on H4+D1 flip or a high-impact blackout within 30 min. Quality score
0-6 (direction 0-2, risk vs H1 ATR, session room, volatility or S/R level
strength, market moving), threshold `minQualityScore` default 3 (0-6).
Support/resistance: swing highs/lows from H1/H4, clustered, touches counted;
entry within 15p of a level, stop beyond the invalidating level (re-runs the
risk gate), 2R target before the opposing level; tested level (>=2 touches)
earns the quality point; failures name the level in the daily summary.
Surprise bias stays neutral: no free, reliable, multi-currency feed carries
actuals + forecast for all 7 majors (FRED US-only, no forecasts; XOOMAR
US-only, forecasts always null; consensus feeds are paid) — recorded in
`netlify/lib/fundamentals.ts`; blackouts keep using the free ForexFactory
JSON calendar; bias machinery works automatically from any feed with
actuals, only the URL changes. Two real bugs found by the selftest while
building: the S/R fixture's 2R target ran into the near resistance (test
fixed, engine was right), and 1.5R computed as 1.4999999999999998 in
floating point (epsilon added to the R comparisons in manageOpenPosition).
No new migration (no new table), no new env vars, no paid services,
ALLOW_LIVE_TRADING stays false. The existing passing AUDUSD rule, its
parameters and the backtest gates are untouched; the upgrade is a NEW rule
version (tick the checkbox when writing rules) that needs its own one-shot
backtest PASS before demo — the fixed AUDUSD PASS does not carry over.
Verified: typecheck clean, npm test clean (130 checks total: intelligence
24, discovery 9, mandate-backtest 8, mandate 38, oauth 12, pipeline 29,
two-strategies 10).

## Capped auto-discovery: the bot searches for rules (2026-12-18)
Trigger: Isaac chose "Build it, but cap the search so it can't overfit"
(2026-12-18) — tired of manual iteration after London breakout failed its
EURUSD and GBPUSD backtests. New: `netlify/lib/discovery.ts` (seeded,
bounded search over the 2 strategies' parameters, reusing fetchHistory +
runMandateBacktest), `netlify/functions/discovery-background.mts`, migration
`20261218000004_discovery.sql` (ct_discovery_runs table, RLS like
ct_backtest_jobs), `components/DiscoveryPanel.tsx`, and
`scripts/discovery-selftest.ts` (9 checks). To support it, the strategies
are now parametrised (`StrategyParams` in netlify/lib/two-strategies.ts;
defaults reproduce the frozen manual rules exactly), rule sets can store
validated discovery parameters (`mandateRuleParameters(strategy, params)`,
server-validated ranges, RR >= 2), and the backtest + live scan run a rule
set's stored parameters exactly as written.
Anti-overfit caps, all enforced in code: default 60 candidates per
strategy+pair (hard cap 120), seeded/deterministic; walk-forward split
(in-sample = history before the last 180 days, validation = sealed 180
days); in-sample gate 30+ trades / expectancy >= 0.1R / PF >= 1.2 / net > 0
/ no cap halt / worst streak < USD 10; validation gate 10+ trades /
expectancy > 0 / PF >= 1.0 / net > 0 / no cap halt / worst streak < USD 10;
ranked by VALIDATION expectancy; risk fixed and never searched (USD 2,
USD 10 cap, RR >= 2, flat by 21:00). Discovery SUGGESTS ONLY: it never
writes rule sets, enables strategies or trades — "Use this rule" prefills
the frozen rule form (parameters + auto-written reason with in-sample and
validation numbers) and the candidate still gets its one-shot backtest.
Top 3 per strategy, pooled across pairs when the same parameters survive
on 2+ pairs. If the 12-minute budget runs out, the run stores the pairs
finished so far and says it is partial. Verified: typecheck clean,
npm test clean (106 checks total: discovery 9, mandate-backtest 8,
mandate 38, oauth 12, pipeline 29, two-strategies 10).

## Real stack-overflow cause found in the backtest engine (2026-12-18)
Trigger: Isaac's screenshot showed EURUSD v1, v2 AND v3 all BACKTEST ERROR
with "Maximum call stack size exceeded". That proved the earlier panel-load
theory wrong: the error was inside the background backtest job itself, not
the panel. Root cause: `runMandateBacktest` computed the newest bar with
`Math.max(...allM15.map(b => b.time))`, spreading ~75k-125k timestamps as
function arguments, which blows V8's call stack. Fix: take the last bar of
each already-sorted symbol state instead (no spread). Regression test runs
130k bars. Retry the LATEST version only (EURUSD v3) — v1/v2 are old
versions of the same rules, and error jobs never spent a rule set, so v3
can be retried. No migration, no new env vars. Verified: typecheck clean,
mandate-backtest selftest 8 checks, pipeline selftest 29 checks,
two-strategies selftest 10 checks.

Trigger: Isaac hit "Run backtest (once)" and saw no result at all. Root
cause in the UI: `backtestFor` filtered out jobs with status 'error', so a
failed job disappeared — no badge, no error text, Run button back as if it
was never run. Fix: error jobs are now shown as BACKTEST ERROR with the
stored reason, plus a "Retry backtest" button (the database gate already
treats an error job as not spent, so retrying the same rule set is legal).
If the reason says the background function never started, the deployed
build is missing the backtest function — redeploy the newest zip. No
migration, no new env vars. Verified: typecheck clean, pipeline selftest
29 checks.

Trigger: Isaac asked why no result showed under the Research pipeline and
why 5 years — 2/3 years is enough. Two causes for no result: (1) writing
rules alone never runs a backtest — "Run backtest (once)" on the rule-set
row starts it, and the pooled card stays BACKTEST PENDING until that job
finishes; (2) 5 years of M15 is ~125k bars / ~250 chunked cTrader requests,
so each backtest was slow and fragile. Fix: MANDATE_BACKTEST_YEARS 5 -> 3
(~75k bars, ~150 chunks), selftests/README updated, min bars stays 20k,
holdout stays 180 days, pooled gate unchanged. Note: the background function reads the
MANDATE_BACKTEST_YEARS constant at run time, not the frozen rule-set
parameters, so rule sets already written (like EURUSD v3) also run on 3
years once this build is deployed — no need to rewrite them. No migration,
no new env vars. Verified: typecheck clean, pipeline selftest 29 checks,
mandate-backtest selftest 7 checks.

Trigger: Isaac's screenshot showed "Maximum call stack size exceeded" in the
red error box at the top of the Research pipeline card. That box is
PipelinePanel's `error` state, set when its Supabase load fails. The load
fetched `result` for up to 200 backtest jobs at once, and a mandate result
carries the full per-trade list, so the browser choked parsing that much
nested JSON at once. Fix: load jobs without `result` first, then fetch the
result only for the latest job per rule set (the only results the panel
ever shows — pooled verdicts and the rule-set list both use the latest).
Load is now wrapped in try/catch with the real error logged to the console
and a Retry button beside the error instead of a dead red box. No DB
migration, no new env vars, no change to backtest verdicts or the 10
backtests Isaac still has to run. Verified: typecheck clean, pipeline
selftest 29 checks pass.

## Two strategies replace Model A/B (2026-12-17)
Trigger: Isaac is tired of Model A/B v1-v3 tweaking (all NOT worth demo;
v3 pooled 84 trades, net about USD +12.64, expectancy about +0.05R,
breadth 2/5, GBPUSD cap-halted, Model A 1 trade total) and chose: just 2
well-known strategies, keep it simpler, strict risk management.

Design decisions:
- Exactly 2 selectable intraday strategies (`netlify/lib/two-strategies.ts`,
  Model A/B engine `model-ab.ts` DELETED; old rule sets are clearable
  spent history only, never backtested/traded again — DB trigger + bot
  gate both refuse them):
  1. `london_breakout`: 09:00-11:00 Lagos M15 range, width sane vs H1
     ATR(14), breakout close +2p after 11:00, retest-bar entry within
     8 M15 bars by 16:00, invalidation on close back inside range, no
     chase after a full range-width run, stop beyond retest low, TP 2R.
  2. `range_mean_reversion`: H1 Bollinger(20,2)+RSI(14) extreme +
     re-entry close, ONLY when ADX(14)<20, target exactly 2R through the
     middle band, skipped if 2R exits the opposite band or entry is past
     the middle band (middle-band-only targets almost never pay 1:2
     against a stop beyond the extreme, so RR is never diluted), stop
     beyond the extreme, H1-close entries only, last entry 19:30 Lagos.
- Donchian/Turtle deliberately NOT used: multi-day holding conflicts
  with no-overnight/no-weekend mandate. Both strategies flat by 21:00
  Lagos EVERY day (backtest sessionClose + live housekeeping), one
  trade per pair per day (backtest + live ct_trades check), market
  entries only (next-bar fill in backtest; no pending orders, so no
  pending-expiry path needed).
- Strict risk unchanged: USD 2/trade, USD 1 after a loss, USD 10 total,
  USD 9,990 floor, RR>=1:2, max 3 open/2 pending/3 combined, 1/pair,
  news blackout live, spread guard, 2-loss pause, correlation guard,
  intraday DD pause, USD 50 profit lock.
- Rule set = strategy + pair, versioned per (strategy, pair) — NEW
  migration `20261217000003_two_strategies.sql` (hypotheses
  london_breakout/range_mean_reversion, version trigger/index per
  strategy+pair, backtest/strategy gates refuse retired Model A/B).
  Pooled verdict PER STRATEGY across EURUSD/GBPUSD/USDJPY/AUDUSD/USDCAD,
  same gate (5/5, >=30 trades, >=0.1R, PF>=1.2 exact, net>0, no cap
  halt, worst streak <USD 10, breadth >=3/5); incomplete never passes.
  Isaac runs 10 backtests: 2 strategies x 5 pairs.
- History: 5 years M15 requested (chunked fetch, background budget
  12 min; ~250 chunks throttled is a few minutes). Broker may return
  less: actual barCount/from/to/days stored and shown, note in result.
  5 years is requested, never silently claimed. Min bars stays 20k.
- UI simple: pick strategy (2 only), pick pair, reason, write rules,
  run backtest once; two pooled cards; clear-old-spent still works for
  Model A/B FAIL sets. Journal setups renamed.
- Honest notes in UI/README/results: well-known != profitable; old
  breakout/mean-reversion studies said NO EDGE 2026-12-11; this is a
  fresh full-trade test with session/range filters; FAIL = kill, not tweak.
- Tests: new `scripts/two-strategies-selftest.ts` (both fire on crafted
  data, ADX blocks mean reversion in trend, session windows block,
  RR gate skips, backtest one/day + flat-by-21:00); pipeline/backtest
  selftests updated; model-ab selftest deleted with the engine.

## v3 — softer H1 gate + pooled 5-pair verdict (2026-12-17)
Trigger: all 5 v2 backtests NOT worth demo. Pooled v2: 35 trades, net
USD -3.99, trade-weighted expectancy about -0.09R (EURUSD 6t +0.60R streak 2,
GBPUSD 5t +0.21R streak 2, USDJPY 10t +0.09R streak 6 / USD 11.37 breach,
AUDUSD 3t -1.03R, USDCAD 11t -0.50R cap-halted streak 8). Model A fired
3 trades total. Diagnostics: strict H1 agreement blocked 579-1,132 Model B
setups per pair. Isaac approved v3 as proposed. No pair dropped, no
cherry-picking, caps unchanged.

1. Relaxed H1 gate, frozen per rule set (`netlify/lib/model-ab.ts`,
   `lib/pipeline.ts`):
   - New `h1AgreementMode`: 'strict' | 'notOpposite' | 'off'. New rule sets
     freeze `parameters.h1Mode = 'notOpposite'` (server-built in
     `mandateRuleParameters`, never from the browser): a flat/neutral H1 no
     longer blocks Model B; only an H1 trend actively against D1/H4 does.
     D1/H4 alignment and >= 2-of-4 zone confluence unchanged.
   - Engine default stays 'strict', and `h1ModeFromParameters` returns
     undefined for pre-v3 parameters, so old rule sets/strategies keep
     exactly the gate they were judged under. Legacy `requireH1Agreement`
     still maps true->strict, false->off.
   - `modelOptionsFromParameters` (models + H1 mode) is now used by BOTH
     `backtest-background.mts` and `mandate-scan.ts`: engine judged = engine
     traded. Diagnostics still count every H1 block as `h1Blocked`; signal
     reasons name the H1 trend and gate mode (short-side wording mapped back
     from inverted space).
2. Risk unchanged: USD 2/trade (USD 1 after a loss today), USD 10 total cap,
   USD 9,990 floor, RR >= 1:2, all guardrails unchanged. No mandate.ts change.
3. Pooled 5-pair verdict (`lib/pipeline.ts` `evaluatePooledVerdict`, UI card
   "Pooled 5-pair verdict — v3" in PipelinePanel):
   - Aggregates the LATEST version per pair for EURUSD, GBPUSD, USDJPY,
     AUDUSD, USDCAD (archived/cleared versions included, so clearing spent
     FAILs cannot erase pooled evidence; the list still hides them, and the
     next-version label now also counts archived versions).
   - Counts a pair only when its latest version is v3 (h1Mode notOpposite)
     AND its one-shot backtest is done. Otherwise INCOMPLETE (x/5) — a
     partial or mixed-generation set can never pass.
   - Shows per-pair table (version, H1 mode, status, trades, expectancy,
     net, streak loss) plus pooled totals and every gate check.
   - Pooled gate: complete 5/5; >= 30 pooled trades; trade-weighted
     expectancy >= 0.1R; pooled PF >= 1.2 exact from stored gross win/loss
     USD sums (missing gross = PF unavailable, gate cannot pass, never
     estimated); pooled net > USD 0; no pair loss-cap halted; worst
     per-pair streak loss strictly < USD 10 (exactly USD 10 hits the floor
     and fails, matching streakSurvival); breadth >= 3/5 pairs net >= 0.
   - Honest limit stated in UI/README/CHANGES: five separate per-pair
     simulations, each with its own USD 10 cap; pooling aggregates stored
     metrics and is NOT a joint portfolio simulation (shared floor, max-3
     and USD-direction caps across pairs not modelled). Pooled YES does not
     unlock a demo strategy; the DB still requires a per-pair PASS.
4. UI: create card explains the v3 H1 gate; each rule-set row shows an
   `H1 strict|notOpposite` badge; clear-old-spent unchanged.
5. Tests: model-ab (flat H1 passes notOpposite without h1Blocked, opposite
   H1 blocks + counts, strict remains default, parameters round-trip),
   pipeline (v3 frozen parameters; pooled pass case; real v2 numbers fail
   pooled; 4/5 incomplete never passes; missing gross PF unavailable;
   streak loss exactly USD 10 fails), mandate-backtest (frozen parameters
   expectation updated). No new migration, no new env vars.
6. Deploy: deploy this zip only (supersedes the 74-file versioning zip).
   Migrations ...000000, ...000001, ...000002 must already have run (they
   have, for v2). Then per pair: optionally Clear old spent rule sets,
   write the new version (v3) with Model A + B ticked and the suggested
   reason in README, Run mandate backtest (once). After all 5, read the
   pooled card. Suggested reason (change pair name each time):
   "v3 retest 2026-12-17: USD 2/trade (USD 1 after a loss), Model B H1 gate
   relaxed to notOpposite (flat H1 no longer blocks, only H1 actively
   against D1/H4 does) after strict H1 blocked 579-1132 setups per pair and
   v2 pooled 35 trades at about -0.09R on EURUSD; D1/H4 alignment and
   2-factor zone confluence unchanged, judged pooled across all 5 pairs."

## Mandate rule-set versions (2026-12-17) — unblocks fresh backtests after entry fixes
Problem: Isaac deployed the Option 1 zip and tried to write fresh EURUSD
rules; the UI refused with "A mandate rule set for EURUSD already exists".
The 20261217000000 unique index allowed only ONE mandate rule set per pair
forever, so once v1 was backtested (spent, one-shot) the fixed entries
could never be judged.
Fix: rule sets are versioned per pair.
- New migration `supabase/migrations/20261217000002_mandate_rule_set_versions.sql`
  (run after ...000000 and ...000001): adds `version` (existing rows = v1),
  drops `idx_ct_rule_sets_mandate_one_per_pair`, adds unique
  `(user_id, symbol, version) where kind='mandate'`, and a BEFORE INSERT
  trigger that assigns max(version)+1 under a per-user+pair advisory lock.
  Old versions stay frozen history; each version is backtested exactly once
  (`ct_backtest_requires_rules` unchanged, keyed on rule_set_id).
- `create-mandate-rule-set` returns the DB-assigned `version`, retries a
  lost version race, and if the migration has not run it says so by name
  instead of the old "already exists" dead end.
- UI: rule sets show `EURUSD v2 · MANDATE v2`, backtested versions are
  labelled "spent — history only", and the create button becomes
  "Write new version (v{n}) for {PAIR}" when a pair already has rules.
- `nextMandateVersion`/`mandateVersionOf` in lib/pipeline.ts mirror the DB
  rule for labels; pipeline-selftest covers v1 -> v2 -> v3 and legacy rows.
CLEARING OLD VERSIONS (Isaac: "clearing old mandate rule sets out, doesn't
want to see them again"): the same migration adds `archived_at` and lets
the frozen trigger accept exactly one update — archiving, changing
nothing else. Deletes still raise. New Netlify function
`archive-mandate-rule-sets` + UI buttons "Clear old spent rule sets (n)"
(card header) and per-row "Clear", both behind a confirm. Only spent
FAIL versions with no strategy can be cleared (verified server-side;
PASS / un-backtested / strategy-backed are refused). Cleared rows are
hidden in the UI and can never be backtested again, but the rows and
their backtest jobs stay in the database as audit history — clearing is
archiving, not hard delete, so a failed idea cannot quietly return.
DEPLOY: deploy the zip AND run the new migration, then Strategies ->
Research pipeline -> "Clear old spent rule sets (5)" -> confirm (the old
FAIL versions disappear) -> pick EURUSD -> reason -> "Write new version
(v2) for EURUSD" -> "Run mandate backtest (once)" on the v2 row. Repeat
per pair.

## Option 1 + entry fixes (2026-12-17)
Isaac's choice after the first real-data backtest (all 5 spread-READY pairs NOT
worth demo): keep the USD 10 total cap, drop risk per trade to USD 2, fix the
entries, prove edge, scale later. The backtest that drove this: EURUSD 13 trades
+0.19R streak 6, GBPUSD 2 trades both lost (cap halted), USDJPY best 27 trades
+0.32R streak 5, AUDUSD 9 trades −0.03R, USDCAD 12 trades −0.17R (cap halted).
Model A fired 0 times on every pair; only Model B traded, with losing streaks
of 3–6. Same day the first closed trade stopped out: USDJPY buy −USD 4.81,
equity USD 9,995.19, remaining loss budget USD 5.19.

STREAK MATH (the reason USD 2 alone is not a fix)
- At USD 2/trade: 3-loss streak = USD 6 (survives), 4-loss = USD 8 (survives),
  5-loss = USD 10 (hits the USD 9,990 floor exactly — does NOT survive),
  6-loss = USD 12 (breaches). The old streaks of 5–6 would still breach.
- Streak-aware risk (`streakAwareRiskUsd`, mandate.ts): after a loss today the
  next trade risks USD 1, so a 2-loss day costs at most USD 2 + USD 1 = USD 3
  before the 2-loss daily pause stops new entries. That buys survival time;
  it does not fix a strategy with 5–6-loss streaks. Only shorter streaks —
  better entries — do that, which is what the Model A/B fixes below aim for.
- Side effect worth knowing: with 3 slots × USD 2, a fresh book can reach at
  most USD 6 planned risk, so the USD 10 total cap is now a backstop (it still
  bites on a legacy/oversized book and via the equity-floor check); the floor
  and the daily pause are the binding protections.

RISK (mandate.ts, mandate-scan.ts, mandate-backtest.ts, backtest-background.mts)
- `MAX_RISK_PER_TRADE_USD` 5 → 2. Total cap USD 10, floor USD 9,990, USD 50
  profit lock, RR ≥ 1:2 unchanged. `sizeForUsdRisk` refuses > USD 2 as before.
- Live scan sizes streak-aware (USD 2 fresh, USD 1 after a loss today);
  the backtest models the same thing per trade (`streakAwareRisk` option,
  default true — set false only to A/B-test it) and stores the risk per
  position, so commissions and R multiples use the actual risk.
- `computeMetrics` streak loss is now the REALISED loss of the longest losing
  run (sum of trade nets), not longest × a flat risk — the two agree exactly
  at flat USD 2 risk, and the realised figure is the honest one when risk
  varies (USD 2, then USD 1).
- Backtest risk now comes from the mandate constant (`riskUsd:
  MAX_RISK_PER_TRADE_USD` passed explicitly in backtest-background.mts), so a
  backtest can never silently run at stale risk again.

MODEL A — DIAGNOSIS + RELAXED GATES (model-ab.ts)
- Diagnosis of "0 trades on every pair": the likeliest eaters were the
  zero-tolerance retest (any M15 close a hair below the zone killed the
  setup), the 2-bar confirmation window (the confirmation candle had to be
  one of the last 2 M15 bars), the 16-bar BOS window, and the risk cap (a
  deep sweep low pushed the stop past 50 pips). No real-data proof of which
  one dominated — that is why diagnostics exist now.
- Relaxed, still real filters: BOS window 16 → 24 structure bars
  (`bosWithinBars`); confirmation window 2 → 4 M15 bars
  (`confirmationWindowM15`, still needs a strong close + engulfing/prev-high
  break); a retest bar counts when its low comes within 3 pips of the zone
  (`retestProximityPips`, touch not required); an M15 close below the zone
  only invalidates when it closes through by more than 2 pips
  (`retestTolerancePips`, was 0). Sweep (reclaim the level), BOS close,
  retest hold and confirmation are all still required. All four are rule-set
  options, so a future rule set can tighten/loosen them deliberately.
- Per-gate diagnostics: every Model A evaluation increments exactly one
  counter in `opts.diagnostics.a` (`trendBlocked, noSweep, sweepNoBos,
  bosInvalidated, noRetest, retestInvalidated, noConfirmation, chased,
  riskBlocked, targetBlocked, fired`). The backtest returns them as
  `modelADiagnostics` / `modelBDiagnostics` and the PipelinePanel renders
  them under the backtest result; the live scan appends the blocking gate to
  its WAIT string. On the synthetic suite the diagnostics already show
  `chased` as the biggest A gate after trend — the next real-data run will
  say which gate actually eats Model A.

MODEL B — TIGHTER ZONES (model-ab.ts)
- H1 trend must now agree with D1/H4 (`requireH1Agreement`, default true).
  A pullback that has already flipped H1 structure is a possible reversal,
  not a pullback to buy. Rule-set option, so the cost of the filter can be
  A/B-tested (`requireH1Agreement: false`).
- Zone confluence (`minConfluence`, default 2): a zone must score at least 2
  of — broken-structure retest, supply/demand origin, prior structure (a
  different swing on H1/H4 at the same level, ±5 pips), unfilled fair value
  gap overlapping the zone. A lone demand origin no longer gets a pending
  order. Rejections are counted (`confluenceRejected`) and the firing
  signal's reason names its factors.
- On synthetic data the stricter B still fires (22 pendings placed in the
  130-weekday run) while A now fires too (5 market trades). Synthetic verdict
  is still NOT worth demo (6 trades, −0.04R), which is expected: synthetic
  data is not evidence.

TESTS: `npm run typecheck` clean; `npm test` exit 0 — 150 ok lines
(mandate-backtest 8, mandate 38, model-ab ALL CHECKS PASSED, oauth 12,
pipeline 13; was 129). `npm run build` clean with dummy env. No live/demo
broker contacted.

DEPLOY / RE-RUN NOTES
- Deploy this zip the same way as the 83-file one; no new env vars. The 5
  rule sets already backtested are SPENT (one-shot gate) — Isaac must write
  NEW rule sets per pair to judge the fixed entries. NOTE: that needs the
  versioning migration in the section above (20261217000002), added after
  the one-per-pair index refused the fresh EURUSD rule set. Do not re-run
  the old versions.
- The live scan's book check assumes existing positions risk at most the
  USD 2 cap; close any open USD 5 positions before deploying (positions
  never carry overnight, so this is at most one trading day of exposure).
- What to send after the next backtest run: per pair — worthDemo verdict,
  trades / expectancy R / profit factor / longest loss streak + streak loss
  vs the USD 10 cap, Model A trades, and the `modelADiagnostics` /
  `modelBDiagnostics` gate counts (they say whether Model A is still
  starved and by which gate).

1. Mandate risk layer (netlify/lib/mandate.ts): USD5/trade, USD10 total, 9990 floor, USD50 profit lock, RR>=2 enforced in legacy engine too, 7 majors only (XAU/GBPJPY/EURJPY removed from study targets), max2/one-per-pair, Lagos window, Friday/weekend rules, USD sizing round-down/refuse.
2. Model A/B pure engine (model-ab.ts) + pending limit orders with GTD expiry verified at broker, cancel sweep, housekeeping close on floor/Friday (mandate-scan.ts wired into execute-strategy for parameters.mode=model_ab).
3. Fundamentals (fundamentals.ts): pluggable calendar (fixture + HTTP JSON), 30-min blackout WAIT, rate/CPI/NFP bias filter, never overrides risk; no calendar = no trade.
4. Backtest (mandate-backtest.ts): past-trendbar fetch adapter (Open API + fixture), slippage+commission, pending fill/expiry modelling, blackout/hours filters, expectancy R, streak survival, per-model/per-pair, holdout, worth-demo/live-forward verdict.
5. OAuth refresh (oauth.ts + shared.ts wiring), .env.example, idempotency clientOrderId dedupe/uncertain/reconcile in ctrader.ts, cancel/close/pending reconcile.
Tests: npm run typecheck clean; mandate 29, oauth 11, pipeline 22, model-ab + study selftests pass. No live/demo broker contacted; synthetic backtest verdict was NOT worth demo (honest negative on synthetic data).

## Model A/B mandate UI path (2026-12-17)

Problem: the Strategies page showed "No strategies / No rules yet" and the
pipeline demanded a CANDIDATE from the old study (all NO EDGE) before any
rules could be written — so the Model A/B mandate backtest in
mandate-backtest.ts was unreachable from the UI.
Fix:
- New card "2 · Model A/B mandate rules — no study needed" in
  PipelinePanel: pick a pair (7 majors), tick Model A and/or B, write a
  reason (min 40 chars). Mandate caps are shown prefilled and read-only
  (USD 5/trade, USD 10 total, USD 9,990 floor, USD 50 profit lock, RR ≥ 1:2,
  max 3 open / 2 pending / 3 combined — amended 2026-12-17 — Lagos 09:00–21:00,
  5-min expiry buffer, 30-min news blackout). Spread comes from the
  measured p90 samples; the pair must be READY or creation is refused.
- New Netlify function create-mandate-rule-set.mts (server builds frozen
  parameters {mode:'model_ab', models}, never the browser) + migration
  20261217000000_mandate_rule_sets.sql (ct_rule_sets.study_id nullable,
  kind 'study'|'mandate', hypothesis 'model_ab', one mandate rule set per
  pair per user). Reuses ct_rule_sets / ct_backtest_jobs, so the one-shot
  backtest trigger and the PASS-gated demo-strategy gate keep working.
- backtest-background.mts branches on kind='mandate': fetches 2 years of
  M15 past data from cTrader, resamples to H1/H4/D1, runs
  runMandateBacktest (spread + slippage + commission, honest limit fills,
  unfilled expiries, 180-day sealed holdout) and stores verdict PASS/FAIL
  from worthDemo plus the full mandate result. UI renders expectancy R,
  profit factor, drawdown, longest-loss-streak survival vs the USD 10 cap,
  per-model / per-pair, pending placed/filled/expired, holdout, and both
  worthDemo and worthLiveForward checks. Honest caveat stored in the
  result: news blackout is NOT modelled for history (no free calendar feed
  covers past dates); Lagos window, expiry, profit lock and loss cap are.
- model-ab.ts: `models` option in ModelAbOptions + modelsFromParameters();
  evaluateWithReasons skips disabled models; mandate-scan passes the
  strategy's models through, so a "B only" backtest is the same engine the
  bot would run.
- Caps aligned to the live mandate (2026-12-17): mandate.ts MAX_OPEN 2→3,
  MAX_TOTAL_EXPOSURES 2→3; mandate-backtest defaults now read those
  constants and the combined cap (open + pending ≤ 3) is enforced for both
  models in the simulation (previously Model B used maxOpen + maxPending).
- StrategiesPanel shows a MODEL A/B · MANDATE badge; mandate strategies are
  created with max 3 open positions.
- Tests: new scripts/mandate-backtest-selftest.ts (7 checks: validation,
  parameters, models parsing, flat-data no-trade verdict NOT worth demo,
  notes passthrough); mandate-selftest updated to the 3-slot cap (30 checks).
  Typecheck clean; full suite passes. No live/demo broker contacted.
- DEPLOY NOTE: run the new migration
  (20261217000000_mandate_rule_sets.sql) in Supabase before using the
  mandate card, and redeploy Netlify so the new function exists.

## Post-delivery verification patch (2026-12-16, same evening)
- OAuth refresh corrected to the Spotware-documented form (help.ctrader.com
  account-authentication, updated 2025-10-21): POST to
  openapi.ctrader.com/apps/token with grant_type/refresh_token/client_id/
  client_secret as query parameters, not a form body. HTTP 200 with non-null
  errorCode is now treated as failure. Never log the token URL (query secrets).
- Calendar: ForexFactory weekly JSON
  (https://nfs.faireconomy.media/ff_calendar_thisweek.json, verified live
  2026-12-16) now parses as-is via the `country` alias; Holiday impact maps to
  low, country "All" rows are dropped, missing actuals keep surprise bias
  neutral. Set as CALENDAR_JSON_URL in .env.example.
- Mandate scan fails closed (WAIT) when the calendar returns zero parseable
  events over the 3-day window, instead of treating it as "no news".
- Tests: oauth query-param form + errorCode-on-200, ForexFactory shape +
  blackout. Typecheck and full test suite re-run before repackaging.

## Legacy strategies removed — Model A/B only (2026-12-17)
Experienced-trader brief: the old strategies are gone entirely, so ONLY Model A/B exists.

REMOVED
- Legacy engine `netlify/lib/strategy.ts` (EMA/RSI trend-pullback, mean reversion, breakout, breakout-continuation,
  structure, smoke_test), `netlify/lib/study.ts` (pattern study), `netlify/lib/backtest.ts` (legacy backtester),
  `netlify/lib/risk.ts` (legacy % risk guard) and `netlify/lib/breakeven.ts`.
- `netlify/functions/study-background.mts` (Study all 14 / Re-study) and `netlify/functions/create-rule-set.mts`
  (study-CANDIDATE rule writing); `scripts/study-selftest.ts`.
- UI: the "Study history" table with old pattern columns, Re-study buttons, the CANDIDATE pick card, the smoke-test
  form, and the BREAKOUT / BREAKOUT CONTINUATION / MEAN REVERSION / STRUCTURE / SMOKE TEST badges.
- `lib/pipeline.ts`: Hypothesis/HYPOTHESES/PRIMARY_LEVEL/STUDY_TARGETS/TESTS_PLANNED/ruleParametersFor/evaluateBacktest/
  liveCaps. `types/api.ts`: legacy BacktestStats/BacktestResult types. `lib/sizing.ts`: riskSizedUnits (legacy % sizing).
- `.env.example`: RISK_* variables, LIVE_MAX_UNITS / LIVE_RISK_PCT_CAP, and the MANDATE_* reserved block (the mandate
  is hardcoded in `netlify/lib/mandate.ts`, not read from env).
- DB: new migration `20261217000001_remove_legacy_strategies.sql` drops the smoke-test carve-out from
  `ct_strategy_pipeline_gate` and rewords the backtest/frozen-rules trigger messages (no study references).
  `ct_pattern_studies` is orphaned (commented in the migration) but kept as applied history; legacy rule-set rows
  are hidden by the UI and can no longer be backtested or traded.

KEPT
- Spread sampling (P90): `sample-spreads` / `spread-now` / `netlify/lib/spread-sampler.ts`, `spreadP90From`
  (renamed from `studySpreadFrom`), `MIN_SPREAD_SAMPLES` 300 over 3+ days.
- Sealed holdout final exam: 180 days (`STUDY_HOLDOUT_DAYS`), one backtest per rule set, DB trigger enforced.
- Pipeline gates: rules -> backtest once -> demo (30 trades / 28 days / PF 1.1) -> live small; demo/live guards
  (`ALLOW_LIVE_TRADING`, `CTRADER_ENVIRONMENT`) and the mandate risk layer (USD 5/trade, USD 10 total, USD 9,990
  floor, USD 50 profit lock, RR >= 1:2, 7 majors, pending limits with verified expiry, 30-min news blackout,
  Lagos 09:00-21:00, no weekend holding).
- Fundamentals/calendar, OAuth refresh + idempotency, `model-ab.ts`, `mandate-scan.ts`, `mandate-backtest.ts`,
  `research.ts` (generic history fetcher, now used by the mandate backtest).

ADDED — safety-first guardrails (capital protection first), in `mandate.ts` and wired into `mandate-scan.ts`,
`mandate-backtest.ts` and tests:
- Spread guard: no trade when the current spread for the pair is wider than its measured p90 threshold; a missing
  live reading also refuses the trade (never trade blind). The bot samples live quotes once per cycle
  (`execute-strategy.mts` `sampleCurrentSpreads`); the backtest models it via `spreadP90ThresholdPips`
  (`spreadGuardBlocked`, `guardrailSkips.spread`).
- Daily loss-streak pause: no new entry after 2 consecutive losing trades that day (`MAX_CONSECUTIVE_LOSSES_PER_DAY`).
- Correlation guard: max 1 USD-long + 1 USD-short exposure at once (`usdDirectionFor`: XXXUSD buy = short USD,
  USDXXX buy = long USD), enforced in `validateOrderIntent` (code `usd_direction_cap`) and in the backtest by
  counting open + pending + queued exposures.
- Intraday drawdown pause: no new entry once equity (realised + unrealised) has fallen USD 10 from the start of the
  Lagos day (`MAX_INTRADAY_DRAWDOWN_USD`), so days that started with banked profit are protected too, not just the
  USD 9,990 floor. Live scan derives day-start equity as balance minus today's realised P/L — exact when flat at
  00:00 Lagos (the usual case); a position carried overnight Mon–Thu leaves its day-start floating out of the
  baseline, documented in `mandate-scan.ts`.
- Shared `Bar` type moved to `netlify/lib/bars.ts` (it lived in the deleted legacy engine).

ADDED — Model A/B backtest reachable without any study gate (the missing piece from the prior task):
- `backtest-background.mts` now branches on `kind='mandate'`: it fetches 2 years of past M15 bars via the broker,
  runs `runMandateBacktest` (spread = measured p90, sealed 180-day holdout, models from the rule set), and stores a
  `MandateBacktestJobResult` (worthDemo PASS/FAIL at the top level, so the DB gate reads it). Legacy rule sets are
  refused with a clear error. UI clicks: Strategies > Research pipeline > card "1 · Model A/B mandate rules" — pick
  pair + models, write the reason, **Write mandate rules for {PAIR}** — then in card "2 · Rules → Backtest → Demo",
  **Run mandate backtest (once)** on the rule set (confirm the once-only dialog). A PASS shows **Create demo strategy**.
- Tests: `npm test` now runs mandate (29 + new guardrail checks), model-ab + backtest guardrails, mandate-backtest,
  oauth, pipeline (no study selftest). Typecheck clean; no live/demo broker contacted.


## Password recovery (2026-12-17)
- AuthGate now has a full forgot-password flow: "Forgot password?" on the sign-in screen sends a Supabase
  recovery email (`resetPasswordForEmail`, generic response so account existence is never revealed); the
  recovery link lands back on the app and opens a "Set a new password" screen (`PASSWORD_RECOVERY` event /
  `type=recovery` hash), updates via `updateUser`, then signs the recovery session out so the new password
  is proven at sign-in. Expired/invalid links show a clear error and prompt for a fresh link. Sign-up
  confirmation now also redirects back to the app origin.
- One Supabase setting is required for the emails to work: Authentication → URL Configuration → Site URL =
  deployed site URL, and Redirect URLs must include it (plus http://localhost:3000 for local dev).
  Documented in README deploy step 1.

## Old-strategy removal — repair (2026-12-17)
- Legacy strategies removed entirely; Model A/B is the only engine: deleted
  netlify/lib/{strategy,study,backtest,breakeven,risk}.ts, netlify/functions/study-background.mts,
  scripts/study-selftest.ts and the study UI / legacy backtest branch / legacy
  execute path (PipelinePanel, backtest-background, execute-strategy,
  StrategiesPanel smoke test, pipeline-selftest rewritten to mandate-only).
  lib/pipeline.ts now exports mandate-only helpers; lib/spread.ts keeps
  spreadP90From (studySpreadFrom alias removed with its callers).
- Repair fixes: removed stray per-symbol `spreadPips` fields in
  scripts/model-ab-selftest.ts (spread is a top-level backtest option);
  `npm test` now clears /tmp/ctrader-selftests first so stale compiled
  study-selftest output can no longer crash the suite.
- Verification: `npm run typecheck` exit 0; `npm test` exit 0 — 5 suites,
  129 ok lines (mandate-backtest 7, mandate 36, model-ab ALL CHECKS PASSED,
  oauth 12, pipeline 13). No live/demo broker contacted.
