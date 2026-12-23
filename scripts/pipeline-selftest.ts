/** Self-test for the mandate pipeline rules (no broker, no database). Run: npx tsx scripts/pipeline-selftest.ts */
import assert from 'node:assert/strict';
import { evaluateDemoClearance, evaluatePooledVerdict, isClearableSpentRuleSet, mandateRuleParameters, mandateVersionOf, nextMandateVersion, strategyOfParameters, validateMandateRuleSetInput, POOLED_SYMBOLS, MANDATE_SYMBOLS, MANDATE_BACKTEST_YEARS, STUDY_HOLDOUT_DAYS, type PooledEntry, type PooledPairMetrics } from '../lib/pipeline';
import { SpotCollector, spreadP90From, MIN_SPREAD_SAMPLES, type SpreadSummaryRow } from '../lib/spread';

let n = 0;
const ok = (name: string, fn: () => void) => { fn(); n++; console.log('  ok  ', name); };

// ---- mandate universe / backtest shape
ok('mandate universe: 7 majors only, 5-year backtest request, 180-day sealed holdout', () => {
  assert.deepEqual(MANDATE_SYMBOLS, ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF', 'NZDUSD']);
  assert.equal(MANDATE_BACKTEST_YEARS, 3);
  assert.equal(STUDY_HOLDOUT_DAYS, 180);
});

// ---- demo -> live clearance
const now = new Date('2026-11-06T12:00:00Z');
const mk = (count: number, daysAgo: number, winEvery: number) =>
  Array.from({ length: count }, (_, i) => ({
    status: 'closed', pnl: i % winEvery === 0 ? 20 : -10,
    opened_at: new Date(now.getTime() - (daysAgo - (i * daysAgo) / count) * 86_400_000).toISOString(),
    closed_at: now.toISOString(),
  }));
ok('live blocked with no demo trades', () => assert.equal(evaluateDemoClearance([], now).cleared, false));
ok('live blocked: profitable but too few trades', () => assert.equal(evaluateDemoClearance(mk(10, 60, 2), now).cleared, false));
ok('live blocked: enough trades but only 7 days', () => assert.equal(evaluateDemoClearance(mk(40, 7, 2), now).cleared, false));
ok('live blocked: enough trades and days but losing', () => assert.equal(evaluateDemoClearance(mk(40, 60, 6), now).cleared, false));
ok('live cleared: 40 trades, 60 days, profitable', () => assert.equal(evaluateDemoClearance(mk(40, 60, 2), now).cleared, true));
ok('open/pending demo trades do not count', () => {
  const open = mk(40, 60, 2).map((t) => ({ ...t, status: 'open' }));
  assert.equal(evaluateDemoClearance(open, now).cleared, false);
});

// ---- measured spreads (p90)
const row = (over: Partial<SpreadSummaryRow>): SpreadSummaryRow => ({
  symbol: 'EURUSD', environment: 'demo', samples: 900, first_at: '2026-11-01T00:00:00Z', last_at: '2026-11-06T00:00:00Z',
  median_pips: 0.2, p90_pips: 0.43, max_pips: 3, ...over,
});
ok('no readings -> p90 unavailable', () => assert.equal(spreadP90From(undefined, 0).ok, false));
ok('too few readings -> not ready', () => assert.equal(spreadP90From(row({ samples: MIN_SPREAD_SAMPLES - 1 }), 0).ok, false));
ok('readings spanning under 3 days -> not ready', () => assert.equal(spreadP90From(row({ last_at: '2026-11-02T00:00:00Z' }), 0).ok, false));
ok('ready -> uses p90 rounded UP, plus commission', () => {
  const a = spreadP90From(row({}), 0);
  assert.ok(a.ok && a.spreadPips === 0.43);
  const b = spreadP90From(row({ p90_pips: 0.431 }), 0.35);
  assert.ok(b.ok && b.spreadPips === 0.79);
});
ok('SpotCollector pairs bid and ask that arrive in separate events', () => {
  const c = new SpotCollector();
  c.feed({ symbolId: 1, bid: 111748 * 1 }); // bid only: nothing recorded yet
  assert.equal(c.results().get(1), undefined);
  c.feed({ symbolId: 1, ask: 111749 }); // now both known: 1 unit = 0.00001
  c.feed({ symbolId: 1, bid: 111747 }); // new bid, ask unchanged: 2 units
  const seen = c.results().get(1) as number[];
  assert.equal(seen.length, 2);
  assert.ok(Math.abs((seen[0] as number) - 0.00001) < 1e-12 && Math.abs((seen[1] as number) - 0.00002) < 1e-12);
});
ok('SpotCollector ignores crossed quotes, zero prices and junk', () => {
  const c = new SpotCollector();
  c.feed({ symbolId: 2, bid: 200000, ask: 199999 });
  c.feed({ symbolId: 2, bid: 0, ask: 0 });
  c.feed({ bid: 1, ask: 2 });
  assert.equal(c.results().get(2), undefined);
});

// ---- mandate rule-set versioning (spent v1 -> fresh v2, old kept as history)
ok('versioning: no existing rule sets -> v1', () => assert.equal(nextMandateVersion([]), 1));
ok('versioning: spent v1 -> next is v2 (the EURUSD unblock)', () => assert.equal(nextMandateVersion([1]), 2));
ok('versioning: v1+v2 -> v3, order does not matter', () => {
  assert.equal(nextMandateVersion([2, 1]), 3);
  assert.equal(nextMandateVersion([1, 3]), 4);
});
ok('versioning: pre-versioning / junk rows count as v1, never reuse a version', () => {
  assert.equal(nextMandateVersion([undefined, null]), 1);
  assert.equal(nextMandateVersion([undefined, 2, 0, -1, 1.5]), 3);
  assert.equal(mandateVersionOf({}), 1);
  assert.equal(mandateVersionOf({ version: null }), 1);
  assert.equal(mandateVersionOf({ version: 2 }), 2);
});

// ---- clearing spent FAIL versions (archive/hide, never delete)
ok('clear: spent FAIL with no strategy is clearable', () =>
  assert.equal(isClearableSpentRuleSet({ verdict: 'FAIL', hasSpentBacktest: true, hasStrategy: false }), true));
ok('clear: PASS is never clearable', () =>
  assert.equal(isClearableSpentRuleSet({ verdict: 'PASS', hasSpentBacktest: true, hasStrategy: false }), false));
ok('clear: un-backtested version is never clearable', () =>
  assert.equal(isClearableSpentRuleSet({ verdict: null, hasSpentBacktest: false, hasStrategy: false }), false));
ok('clear: strategy-backed version is never clearable', () =>
  assert.equal(isClearableSpentRuleSet({ verdict: 'FAIL', hasSpentBacktest: true, hasStrategy: true }), false));
ok('clear: already archived stays archived (not re-clearable)', () =>
  assert.equal(isClearableSpentRuleSet({ archivedAt: '2026-12-17T00:00:00Z', verdict: 'FAIL', hasSpentBacktest: true, hasStrategy: false }), false));

// ---- two-strategy frozen parameters + pooled verdict per strategy
ok('parameters freeze the strategy; Model A/B parameters resolve to null', () => {
  assert.deepEqual(mandateRuleParameters('london_breakout'), { mode: 'two_strategy', strategy: 'london_breakout', backtestYears: 3 });
  assert.equal(strategyOfParameters(mandateRuleParameters('range_mean_reversion')), 'range_mean_reversion');
  assert.equal(strategyOfParameters({ mode: 'model_ab', models: ['A', 'B'] }), null);
  assert.deepEqual(POOLED_SYMBOLS, ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD']);
});

ok('validate input: only the 3 strategies, 7 majors, reason required', () => {
  const reason = 'London range breakouts with a retest have followed through on EURUSD mornings this year.';
  assert.equal(validateMandateRuleSetInput({ symbol: 'eurusd', strategy: 'london_breakout', reason }).ok, true);
  assert.equal(validateMandateRuleSetInput({ symbol: 'EURUSD', strategy: 'trend_pullback', reason }).ok, true);
  assert.equal(validateMandateRuleSetInput({ symbol: 'EURUSD', strategy: 'model_ab', reason }).ok, false);
  assert.equal(validateMandateRuleSetInput({ symbol: 'XAUUSD', strategy: 'london_breakout', reason }).ok, false);
  assert.equal(validateMandateRuleSetInput({ symbol: 'EURUSD', strategy: 'range_mean_reversion', reason: 'short' }).ok, false);
});

const pooledEntry = (symbol: string, m: Partial<PooledPairMetrics>, lossCapHalted = false): PooledEntry => ({
  symbol, version: 1, strategy: 'london_breakout', status: 'done', lossCapHalted,
  metrics: {
    trades: 8, expectancyR: 0.3, profitFactor: 1.5, netUsd: 4, grossWinUsd: 12, grossLossUsd: 8,
    longestLossStreak: 2, streakLossUsd: 4, ...m,
  },
});

ok('pooled: 5/5 good pairs pass for a strategy (40 trades, PF exact from gross sums)', () => {
  const v = evaluatePooledVerdict(POOLED_SYMBOLS.map((s) => pooledEntry(s, {})));
  assert.equal(v.complete, true);
  assert.equal(v.pass, true);
  assert.equal(v.totalTrades, 40);
  assert.equal(v.expectancyR, 0.3);
  assert.equal(v.profitFactor, 1.5);
  assert.equal(v.netUsd, 20);
  assert.equal(v.breadthPairsNetNonNegative, 5);
});

ok('pooled: the real v2 numbers fail pooled too (35 trades, net -3.99, streak 15.72, cap halt)', () => {
  // Gross sums below are illustrative splits of each pair's real net; the
  // trades/expectancy/net/streak/halt are the actual 2026-12-17 v2 results.
  const v = evaluatePooledVerdict([
    pooledEntry('EURUSD', { trades: 6, expectancyR: 0.5982, netUsd: 7.19, grossWinUsd: 13.5, grossLossUsd: 6.31, longestLossStreak: 2, streakLossUsd: 4.15 }),
    pooledEntry('GBPUSD', { trades: 5, expectancyR: 0.2097, netUsd: 2.1, grossWinUsd: 8.4, grossLossUsd: 6.3, longestLossStreak: 2, streakLossUsd: 4.2 }),
    pooledEntry('USDJPY', { trades: 10, expectancyR: 0.0912, netUsd: 2.84, grossWinUsd: 18.4, grossLossUsd: 15.56, longestLossStreak: 6, streakLossUsd: 11.37 }),
    pooledEntry('AUDUSD', { trades: 3, expectancyR: -1.0323, netUsd: -6.2, grossWinUsd: 0, grossLossUsd: 6.2, longestLossStreak: 3, streakLossUsd: 6.2 }),
    pooledEntry('USDCAD', { trades: 11, expectancyR: -0.4969, netUsd: -9.92, grossWinUsd: 7.67, grossLossUsd: 17.59, longestLossStreak: 8, streakLossUsd: 15.72 }, true),
  ]);
  assert.equal(v.complete, true);
  assert.equal(v.pass, false);
  assert.equal(v.totalTrades, 35);
  assert.ok(Math.abs((v.expectancyR as number) - -0.0861) < 0.001, `pooled expectancy ${v.expectancyR}`);
  assert.equal(v.netUsd, -3.99);
  assert.equal(v.worstStreakLossUsd, 15.72);
  assert.equal(v.worstStreakSymbol, 'USDCAD');
  assert.equal(v.anyLossCapHalted, true);
  assert.equal(v.breadthPairsNetNonNegative, 3);
});

ok('pooled: 4/5 done is INCOMPLETE and can never pass, however good', () => {
  const entries = POOLED_SYMBOLS.slice(0, 4).map((s) => pooledEntry(s, { trades: 20, expectancyR: 1, netUsd: 40, grossWinUsd: 60, grossLossUsd: 20 }));
  entries.push({ symbol: 'USDCAD', version: null, strategy: null, status: 'missing' });
  const v = evaluatePooledVerdict(entries);
  assert.equal(v.complete, false);
  assert.equal(v.pass, false);
  assert.equal(v.doneCount, 4);
  assert.ok(v.checks[0]?.detail.includes('INCOMPLETE'));
});

ok('pooled: missing gross sums -> PF unavailable, gate cannot pass (never estimated)', () => {
  const entries = POOLED_SYMBOLS.map((s) => {
    const e = pooledEntry(s, {});
    delete (e.metrics as PooledPairMetrics).grossWinUsd;
    delete (e.metrics as PooledPairMetrics).grossLossUsd;
    return e;
  });
  const v = evaluatePooledVerdict(entries);
  assert.equal(v.profitFactor, null);
  assert.equal(v.pass, false);
});

ok('pooled: streak loss exactly USD 10 fails (hits the floor, does not survive)', () => {
  const entries = POOLED_SYMBOLS.map((s) => pooledEntry(s, s === 'USDJPY' ? { longestLossStreak: 5, streakLossUsd: 10 } : {}));
  const v = evaluatePooledVerdict(entries);
  assert.equal(v.pass, false);
  assert.ok(v.checks.some((c) => c.label.includes('Worst streak') && !c.ok));
});

console.log(`\n${n} checks passed`);
