/**
 * Self-test for the two-strategy mandate path (no broker, no network):
 * rule-set validation/parameters,
 * mandate-backtest caps (3 open / 2 pending / 3 combined, amended
 * 2026-12-17), and the verdict/notes shape the UI renders.
 * Run: npx tsx scripts/mandate-backtest-selftest.ts
 */
import assert from 'node:assert/strict';
import { MAX_OPEN_POSITIONS, MAX_PENDING_ORDERS, MAX_TOTAL_EXPOSURES } from '../netlify/lib/mandate';
import { runMandateBacktest, type MandateBacktestResult } from '../netlify/lib/mandate-backtest';
import type { Bar } from '../netlify/lib/bars';
import {
  mandateRuleParameters,
  validateMandateRuleSetInput,
} from '../lib/pipeline';

let n = 0;
const ok = (name: string, fn: () => void): void => {
  fn();
  n++;
  console.log('  ok  ', name);
};

const REASON = 'London session range breakouts with a retest have followed through on EURUSD mornings this year.';

/** Flat M15 bars, Mon–Fri 2026-12-14..18, 08:00–20:00 UTC (= 09:00–21:00 Lagos). No structure, so no signal should fire. */
function flatBars(): Bar[] {
  const bars: Bar[] = [];
  for (let day = 14; day <= 18; day++) {
    for (let m = 8 * 60; m < 20 * 60; m += 15) {
      const time = Date.UTC(2026, 11, day, Math.floor(m / 60), m % 60);
      bars.push({ time, open: 1.1, high: 1.1, low: 1.1, close: 1.1 });
    }
  }
  return bars;
}

function main(): void {
  ok('mandate caps: 3 open / 2 pending / 3 combined (amended 2026-12-17)', () => {
    assert.equal(MAX_OPEN_POSITIONS, 3);
    assert.equal(MAX_PENDING_ORDERS, 2);
    assert.equal(MAX_TOTAL_EXPOSURES, 3);
  });

  ok('validateMandateRuleSetInput: accepts a valid pair/strategy/reason', () => {
    const v = validateMandateRuleSetInput({ symbol: 'eurusd', strategy: 'london_breakout', reason: REASON });
    assert.equal(v.ok, true);
    if (v.ok) { assert.equal(v.symbol, 'EURUSD'); assert.equal(v.strategy, 'london_breakout'); }
  });
  ok('validateMandateRuleSetInput: rejects gold, retired Model A/B, short reason', () => {
    assert.equal(validateMandateRuleSetInput({ symbol: 'XAUUSD', strategy: 'london_breakout', reason: REASON }).ok, false);
    assert.equal(validateMandateRuleSetInput({ symbol: 'EURUSD', strategy: 'model_ab', reason: REASON }).ok, false);
    assert.equal(validateMandateRuleSetInput({ symbol: 'EURUSD', strategy: 'range_mean_reversion', reason: 'too short' }).ok, false);
  });

  ok('mandateRuleParameters: frozen two_strategy parameters', () => {
    assert.deepEqual(mandateRuleParameters('london_breakout'), { mode: 'two_strategy', strategy: 'london_breakout', backtestYears: 3 });
    assert.deepEqual(mandateRuleParameters('range_mean_reversion'), { mode: 'two_strategy', strategy: 'range_mean_reversion', backtestYears: 3 });
  });

  ok('runMandateBacktest: flat data fires nothing, verdict is NOT worth demo, notes pass through', () => {
    const result: MandateBacktestResult = runMandateBacktest({
      symbols: [{ symbol: 'EURUSD', m15Bars: flatBars(), events: [] }],
      spreadPips: 1.05,
      holdoutDays: 0,
      strategy: 'london_breakout',
      notes: ['News blackout NOT modelled: no free calendar feed covers past dates.'],
    });
    assert.equal(result.metrics.trades, 0);
    assert.equal(result.pendingPlaced, 0);
    assert.equal(result.verdict.worthDemo.pass, false);
    assert.equal(result.verdict.worthLiveForward.pass, false);
    assert.ok(result.verdict.worthDemo.reasons.some((r) => r.includes('trades 0')));
    assert.deepEqual(result.notes, ['News blackout NOT modelled: no free calendar feed covers past dates.']);
    assert.equal(result.perStrategy.london_breakout.trades, 0);
    assert.equal(result.perStrategy.range_mean_reversion.trades, 0);
  });

  ok('runMandateBacktest: diagnostics name the blocking gate (flat data)', () => {
    const result = runMandateBacktest({
      symbols: [{ symbol: 'EURUSD', m15Bars: flatBars(), events: [] }],
      spreadPips: 1.05, holdoutDays: 0, strategy: 'london_breakout',
    });
    assert.equal(result.strategyDiagnostics.fired, 0);
    assert.ok(Object.values(result.strategyDiagnostics).reduce((a, b) => a + b, 0) > 0);
  });

  ok('runMandateBacktest: mean-reversion strategy option is honoured', () => {
    const result = runMandateBacktest({
      symbols: [{ symbol: 'EURUSD', m15Bars: flatBars(), events: [] }],
      spreadPips: 1.05,
      holdoutDays: 0,
      strategy: 'range_mean_reversion',
    });
    assert.equal(result.strategy, 'range_mean_reversion');
    assert.equal(result.metrics.trades, 0);
  });

  ok('runMandateBacktest: 130k bars do not blow the call stack (2026-12-18 regression)', () => {
    // 130k flat M15 bars: the old Math.max(...times) spread blew the stack
    // at this size and killed every EURUSD backtest with "Maximum call
    // stack size exceeded". Holdout 180 days is applied from the newest
    // bar, so the run must complete and report a holdout.
    const bars: Bar[] = [];
    const start = Date.UTC(2021, 0, 4, 8, 0);
    for (let i = 0; i < 130_000; i++) bars.push({ time: start + i * 900_000, open: 1.1, high: 1.1, low: 1.1, close: 1.1 });
    const result = runMandateBacktest({
      symbols: [{ symbol: 'EURUSD', m15Bars: bars, events: [] }],
      spreadPips: 1.05,
      holdoutDays: 180,
      strategy: 'london_breakout',
    });
    assert.equal(result.metrics.trades, 0);
    assert.equal(result.holdoutDays, 180);
    assert.ok(result.holdout !== null);
  });

  console.log(`\n${n} checks passed`);
}

main();
