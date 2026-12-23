/**
 * Self-test for capped auto-discovery (no broker, no network, no database):
 *  (a) the search finds a planted edge and invents none on flat data,
 *  (b) a candidate that passes in-sample but fails validation is rejected,
 *  (c) the caps are enforced (streak >= USD 10 rejected even with a
 *      positive expectancy; RR < 2 and unknown params rejected),
 *  (d) discovery is pure: same input -> identical output, inputs unmutated,
 *      and it returns data only (it never writes rule sets or enables
 *      strategies — there is no DB/client in this module at all).
 * Run: npx tsx scripts/discovery-selftest.ts
 */
import assert from 'node:assert/strict';
import {
  DISCOVERY_MAX_CANDIDATES,
  generateCandidates,
  passesInSample,
  passesValidation,
  searchDiscovery,
  topCandidatesAcrossPairs,
  type DiscoveryCandidate,
  type DiscoveryMetrics,
} from '../netlify/lib/discovery';
import { DEFAULT_STRATEGY_PARAMS, validateStrategyParams, type StrategyParams } from '../netlify/lib/two-strategies';
import { mandateRuleParameters } from '../lib/pipeline';
import type { Bar } from '../netlify/lib/bars';

let n = 0;
const ok = (name: string, fn: () => void): void => {
  fn();
  n++;
  console.log('  ok  ', name);
};

const DAY_MS = 86_400_000;

/**
 * Synthetic weekdays, 08:00-20:00 UTC (= 09:00-21:00 Lagos), 48 M15 bars/day.
 * Each day prints the textbook London pattern: a flat 30-pip 09:00-11:00
 * Lagos range (1.1000-1.1030), a breakout close above it, a retest bar that
 * dips to the edge and closes back outside, then either a run to the 2R
 * target ("win" day) or a drop through the stop ("lose" day).
 */
function patternBars(totalDays: number, winIf: (dayIndex: number) => boolean): Bar[] {
  const bars: Bar[] = [];
  const start = Date.UTC(2024, 0, 1);
  let dayIndex = 0;
  for (let d = 0; d < totalDays; d++) {
    const dayStart = start + d * DAY_MS;
    const wd = new Date(dayStart).getUTCDay();
    if (wd === 0 || wd === 6) continue;
    const win = winIf(dayIndex);
    dayIndex++;
    // mins are minutes after 08:00 UTC (= 09:00 Lagos); the day runs 08:00-20:00 UTC.
    const bar = (mins: number, open: number, high: number, low: number, close: number): void => {
      bars.push({ time: dayStart + (8 * 60 + mins) * 60_000, open, high, low, close });
    };
    // 08:00-10:00 UTC: the 09:00-11:00 Lagos range, 1.1000-1.1020.
    for (let m = 0; m < 120; m += 15) {
      bar(m, 1.1015, 1.103, 1.1, m % 30 === 0 ? 1.1015 : 1.1018);
    }
    // 10:00 UTC: breakout close above the range (+2p buffer).
    bar(120, 1.1015, 1.1036, 1.1015, 1.1035);
    // 10:15 UTC: retest — dips to the edge, closes back outside, directional.
    bar(135, 1.1035, 1.1039, 1.1029, 1.1038);
    if (win) {
      bar(150, 1.1038, 1.105, 1.1038, 1.105);
      bar(165, 1.105, 1.1065, 1.105, 1.106);
    } else {
      bar(150, 1.1038, 1.1039, 1.1025, 1.1026);
      bar(165, 1.1026, 1.1027, 1.102, 1.1022);
    }
    // Rest of the day flat; the trade is already closed by now.
    for (let m = 180; m < 720; m += 15) {
      bar(m, 1.102, 1.1021, 1.1019, 1.102);
    }
  }
  return bars;
}

function flatBars(totalDays: number): Bar[] {
  const bars: Bar[] = [];
  const start = Date.UTC(2024, 0, 1);
  for (let d = 0; d < totalDays; d++) {
    const dayStart = start + d * DAY_MS;
    const wd = new Date(dayStart).getUTCDay();
    if (wd === 0 || wd === 6) continue;
    for (let m = 0; m < 720; m += 15) {
      bars.push({ time: dayStart + (8 * 60 + m) * 60_000, open: 1.1, high: 1.1, low: 1.1, close: 1.1 });
    }
  }
  return bars;
}

function main(): void {
  ok('generateCandidates: deterministic, defaults first, capped at 120', () => {
    const a = generateCandidates('london_breakout', 120, 1);
    const b = generateCandidates('london_breakout', 120, 1);
    assert.deepEqual(a, b);
    assert.deepEqual(a[0], DEFAULT_STRATEGY_PARAMS);
    assert.ok(a.length <= DISCOVERY_MAX_CANDIDATES);
    assert.notEqual(generateCandidates('london_breakout', 60, 1), generateCandidates('london_breakout', 60, 2));
  });

  ok('validateStrategyParams: rejects RR below 2, unknown keys, out-of-range values', () => {
    assert.equal(validateStrategyParams({ rrTarget: 1.5 }).ok, false);
    assert.equal(validateStrategyParams({ nope: 1 }).ok, false);
    assert.equal(validateStrategyParams({ bbPeriod: 99 }).ok, false);
    assert.equal(validateStrategyParams({ rangeEndMin: 500, rangeStartMin: 600 }).ok, false);
    const good = validateStrategyParams({ rrTarget: 2.5, bbPeriod: 14 });
    assert.equal(good.ok, true);
    if (good.ok) {
      assert.equal(good.params.rrTarget, 2.5);
      assert.equal(good.params.bbPeriod, 14);
      assert.equal(good.params.rsiLow, DEFAULT_STRATEGY_PARAMS.rsiLow); // unspecified = default
    }
  });

  ok('mandateRuleParameters: stores validated discovery params; rejects invalid ones', () => {
    const withParams = mandateRuleParameters('london_breakout', { rrTarget: 2.5 });
    assert.deepEqual((withParams.params as Record<string, unknown>).rrTarget, 2.5);
    assert.deepEqual(mandateRuleParameters('london_breakout'), {
      mode: 'two_strategy', strategy: 'london_breakout', backtestYears: 3,
    });
    assert.throws(() => mandateRuleParameters('london_breakout', { rrTarget: 1 }), /RR|between 2 and 3/);
  });

  ok('(a) planted edge: search finds the default London rule on winning data', () => {
    const bars = patternBars(700, () => true);
    assert.ok(bars.length >= 20_000, `need 20k bars, got ${bars.length}`);
    const result = searchDiscovery({ strategy: 'london_breakout', symbol: 'EURUSD', m15Bars: bars, spreadPips: 1.05, seed: 1, maxCandidates: 8 });
    assert.ok(result.candidates.length > 0, `expected survivors, rejected=${JSON.stringify(result.rejected)}`);
    const found = result.candidates.some((c) => JSON.stringify(c.params) === JSON.stringify(DEFAULT_STRATEGY_PARAMS));
    assert.ok(found, 'the planted default rule should survive both gates');
    for (const c of result.candidates) {
      assert.ok(c.validation.expectancyR > 0);
      assert.ok(c.validation.streakLossUsd < 10);
      assert.equal(c.validation.lossCapHalted, false);
    }
  });

  ok('(a) flat data: search invents no edge', () => {
    const bars = flatBars(700);
    const result = searchDiscovery({ strategy: 'london_breakout', symbol: 'EURUSD', m15Bars: bars, spreadPips: 1.05, seed: 1, maxCandidates: 8 });
    assert.equal(result.candidates.length, 0);
    assert.ok(result.rejected.noTrades > 0);
  });

  ok('(b) in-sample winner that fails validation is rejected', () => {
    // First ~520 calendar days win, last 180 calendar days (the sealed
    // validation window) lose: the rule looks great in-sample, then fails.
    const bars = patternBars(700, (dayIndex) => dayIndex < 372);
    const result = searchDiscovery({ strategy: 'london_breakout', symbol: 'EURUSD', m15Bars: bars, spreadPips: 1.05, seed: 1, maxCandidates: 8 });
    assert.equal(result.candidates.length, 0);
    assert.ok((result.rejected.validation ?? 0) >= 1, `expected validation rejections, got ${JSON.stringify(result.rejected)}`);
    assert.ok(result.inSampleSurvivors >= 1, 'at least one candidate must have passed in-sample first');
  });

  ok('(c) caps: streak >= USD 10 rejected even with positive expectancy', () => {
    const good: DiscoveryMetrics = {
      trades: 100, expectancyR: 0.5, profitFactor: 2, netUsd: 50,
      longestLossStreak: 6, streakLossUsd: 12, lossCapHalted: false,
    };
    assert.equal(passesInSample(good), false, 'USD 12 streak must fail the in-sample gate');
    assert.equal(passesValidation(good), false, 'USD 12 streak must fail the validation gate');
    const okStreak: DiscoveryMetrics = { ...good, streakLossUsd: 9.99, longestLossStreak: 5 };
    assert.equal(passesInSample(okStreak), true);
    const halted: DiscoveryMetrics = { ...good, streakLossUsd: 5, lossCapHalted: true };
    assert.equal(passesInSample(halted), false, 'a cap halt rejects even a profitable candidate');
    const thin: DiscoveryMetrics = { ...good, streakLossUsd: 5, trades: 29 };
    assert.equal(passesInSample(thin), false, '29 trades is below the 30-trade minimum');
    const valThin: DiscoveryMetrics = { ...good, streakLossUsd: 5, trades: 9, expectancyR: 0.2 };
    assert.equal(passesValidation(valThin), false, '9 validation trades is below the 10-trade minimum');
  });

  ok('(c) topCandidatesAcrossPairs: same params on 2+ pairs pool; lone pairs stay per-pair', () => {
    const bars = patternBars(700, () => true);
    const eur = searchDiscovery({ strategy: 'london_breakout', symbol: 'EURUSD', m15Bars: bars, spreadPips: 1.05, seed: 1, maxCandidates: 8 });
    const gbp = searchDiscovery({ strategy: 'london_breakout', symbol: 'GBPUSD', m15Bars: bars, spreadPips: 1.05, seed: 1, maxCandidates: 8 });
    assert.ok(eur.candidates.length > 0 && gbp.candidates.length > 0);
    const top = topCandidatesAcrossPairs([eur.candidates, gbp.candidates]);
    assert.ok(top.length > 0 && top.length <= 3);
    const pooled = top.find((c) => c.pooled);
    assert.ok(pooled, 'identical defaults surviving on both pairs should pool');
    assert.deepEqual(pooled?.pairs, ['EURUSD', 'GBPUSD']);
  });

  ok('(d) discovery is pure: deterministic, inputs unmutated, data only', () => {
    const bars = patternBars(700, () => true);
    const before = JSON.stringify(bars);
    const a = searchDiscovery({ strategy: 'london_breakout', symbol: 'EURUSD', m15Bars: bars, spreadPips: 1.05, seed: 1, maxCandidates: 8 });
    const b = searchDiscovery({ strategy: 'london_breakout', symbol: 'EURUSD', m15Bars: bars, spreadPips: 1.05, seed: 1, maxCandidates: 8 });
    assert.deepEqual(a, b, 'same input must give identical output');
    assert.equal(JSON.stringify(bars), before, 'input bars must not be mutated');
    // No rule sets, no strategies, no trades are created by a search:
    // the result is plain data (candidates + counts + notes) only.
    assert.ok(!('ruleSetId' in a) && !('strategyId' in a) && !('trade' in a));
  });

  ok('trend_pullback: generateCandidates is bounded, deduped, defaults first, EMA cross-check holds', () => {
    const a = generateCandidates('trend_pullback', 60, 1);
    const b = generateCandidates('trend_pullback', 60, 1);
    assert.deepEqual(a, b);
    assert.deepEqual(a[0], DEFAULT_STRATEGY_PARAMS);
    assert.ok(a.length >= 1 && a.length <= 60);
    assert.equal(new Set(a.map((p) => JSON.stringify(p))).size, a.length, 'no duplicates');
    for (const p of a) {
      assert.ok(p.trendEmaSlow > p.trendEmaFast, `slow ${p.trendEmaSlow} must exceed fast ${p.trendEmaFast}`);
      assert.equal(validateStrategyParams(p).ok, true);
    }
    assert.ok(generateCandidates('trend_pullback', 200, 1).length <= DISCOVERY_MAX_CANDIDATES, 'hard cap 120');
  });

  ok('trend_pullback: searchDiscovery returns a well-formed result (no survivors is valid)', () => {
    const bars = patternBars(700, () => true);
    const result = searchDiscovery({ strategy: 'trend_pullback', symbol: 'EURUSD', m15Bars: bars, spreadPips: 1.05, seed: 1, maxCandidates: 8 });
    assert.equal(result.strategy, 'trend_pullback');
    assert.equal(result.symbol, 'EURUSD');
    assert.ok(result.evaluated >= 1 && result.evaluated <= 8);
    assert.equal(
      result.evaluated,
      (result.rejected.noTrades ?? 0) + (result.rejected.inSample ?? 0) + (result.rejected.validation ?? 0) + result.candidates.length,
      'every evaluated candidate is accounted for (noTrades / inSample / validation / survivor)',
    );
    for (const c of result.candidates) {
      assert.equal(c.strategy, 'trend_pullback');
      assert.ok(c.validation.expectancyR > 0);
      assert.ok(c.validation.streakLossUsd < 10);
      assert.equal(c.validation.lossCapHalted, false);
    }
    // The London-pattern bars carry no D1/H4 trend-pullback edge, so
    // zero survivors here is the honest answer, not a failure.
    if (result.candidates.length === 0) assert.ok(result.note.length > 0);
  });

  ok('trend_pullback: topCandidatesAcrossPairs pools identical params across pairs', () => {
    const params: StrategyParams = { ...DEFAULT_STRATEGY_PARAMS, trendEmaFast: 10, trendEmaSlow: 30, pullbackEmaPeriod: 10 };
    const mk = (symbol: string): DiscoveryCandidate => ({
      strategy: 'trend_pullback',
      pairs: [symbol],
      pooled: false,
      params,
      inSample: { trades: 40, expectancyR: 0.2, profitFactor: 1.5, netUsd: 16, longestLossStreak: 3, streakLossUsd: 6, lossCapHalted: false },
      validation: { trades: 20, expectancyR: 0.15, profitFactor: 1.3, netUsd: 6, longestLossStreak: 2, streakLossUsd: 4, lossCapHalted: false },
      pooledValidation: { trades: 20, expectancyR: 0.15, profitFactor: 1.3, netUsd: 6, longestLossStreak: 2, streakLossUsd: 4, lossCapHalted: false, breadthPairsNetNonNegative: 1 },
    });
    const top = topCandidatesAcrossPairs([[mk('EURUSD')], [mk('GBPUSD')]]);
    assert.ok(top.length > 0 && top.length <= 3);
    const pooled = top.find((c) => c.pooled);
    assert.ok(pooled, 'identical trend-pullback params surviving on both pairs should pool');
    assert.deepEqual(pooled?.pairs, ['EURUSD', 'GBPUSD']);
    assert.equal(pooled?.validation.trades, 40);
  });

  console.log(`\n${n} checks passed`);
}

main();
