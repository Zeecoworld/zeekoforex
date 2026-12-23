/**
 * Self-test for the intelligence upgrade (2026-12-19, new version only,
 * disabled by default): validation, HTF direction + hard no-counter-trend
 * rule, quality score, support/resistance levels, trade management,
 * backtest modelling, daily-summary categorisation, rule-set plumbing.
 * Synthetic data only — no live/demo broker contacted.
 */
import assert from 'node:assert/strict';
import type { Bar } from '../netlify/lib/bars';
import {
  ENABLED_INTELLIGENCE_DEFAULTS,
  applySupportResistance,
  findSwingLevels,
  htfDirection,
  intelligenceFromParameters,
  manageOpenPosition,
  scoreSetup,
  tfDirection,
  validateIntelligenceOptions,
  type IntelligenceOptions,
} from '../netlify/lib/intelligence';
import {
  emptyStrategyDiagnostics,
  evaluateLondonBreakout,
  evaluateRangeMeanReversion,
} from '../netlify/lib/two-strategies';
import { runMandateBacktest } from '../netlify/lib/mandate-backtest';
import { mandateRuleParameters } from '../lib/pipeline';
import { categorizeSkip, summarizeDay } from '../lib/daily-summary';
import type { Trade } from '../types/trading';

let n = 0;
const ok = (name: string, fn: () => void): void => { fn(); n++; console.log('  ok  ', name); };
const PIP = 0.0001;
// Monday 2026-12-14. Lagos = UTC+1, so 09:00 Lagos = 08:00 UTC.
const lagos = (h: number, m = 0, day = 14): number => Date.UTC(2026, 11, day, h - 1, m);

const INTEL: IntelligenceOptions = { ...ENABLED_INTELLIGENCE_DEFAULTS };

// --- Validation -----------------------------------------------------------

ok('intelligence: defaults are disabled; enabled defaults validate', () => {
  assert.equal(ENABLED_INTELLIGENCE_DEFAULTS.enabled, true);
  const d = validateIntelligenceOptions({});
  assert.equal(d.ok, true);
  if (d.ok) assert.equal(d.options.enabled, false);
  const e = validateIntelligenceOptions({ enabled: true });
  assert.equal(e.ok, true);
  if (e.ok) {
    assert.equal(e.options.breakevenAtR, 1);
    assert.equal(e.options.trailAtR, 1.5);
    assert.equal(e.options.minQualityScore, 3);
    assert.equal(e.options.supportResistance, true);
  }
});

ok('intelligence: bad values are rejected, never silently replaced', () => {
  assert.equal(validateIntelligenceOptions({ minQualityScore: 7 }).ok, false);
  assert.equal(validateIntelligenceOptions({ trailAtR: 0.5, breakevenAtR: 1 }).ok, false);
  assert.equal(validateIntelligenceOptions({ levelProximityPips: 100 }).ok, false);
  assert.equal(validateIntelligenceOptions({ unknownKnob: 1 }).ok, false);
  assert.equal(validateIntelligenceOptions({ enabled: 'yes' }).ok, false);
});

ok('intelligence: rule-set plumbing stores it, absent stays plain', () => {
  const plain = mandateRuleParameters('range_mean_reversion');
  assert.equal(intelligenceFromParameters(plain), null);
  const withIntel = mandateRuleParameters('range_mean_reversion', undefined, { enabled: true });
  const read = intelligenceFromParameters(withIntel);
  assert.ok(read && read.enabled);
  assert.equal(read?.supportResistance, true);
  assert.equal(intelligenceFromParameters({ intelligence: { enabled: true, minQualityScore: 99 } }), null);
  assert.throws(() => mandateRuleParameters('range_mean_reversion', undefined, { minQualityScore: 99 }), /Invalid intelligence options/);
});

// --- Direction ------------------------------------------------------------

function trendBars(startClose: number, step: number, count = 40, halfRange = 0.0005): Bar[] {
  return Array.from({ length: count }, (_, i) => {
    const c = startClose + step * i;
    return { time: lagos(12) - (count - i) * 3_600_000, open: c, high: c + halfRange, low: c - halfRange, close: c };
  });
}

ok('direction: rising bars read with-trend for BUY, against for SELL; flat bars read flat', () => {
  const up = trendBars(1.08, 0.0004);
  assert.equal(tfDirection(up, 'BUY'), 'with');
  assert.equal(tfDirection(up, 'SELL'), 'against');
  const flat = trendBars(1.1, 0);
  assert.equal(tfDirection(flat, 'BUY'), 'flat');
  assert.equal(tfDirection(flat, 'SELL'), 'flat');
  assert.equal(tfDirection(up.slice(0, 10), 'BUY'), null); // too few bars: unscored, never guessed
});

ok('direction: htfDirection scores each timeframe, unscored counts as flat', () => {
  const up = trendBars(1.08, 0.0004);
  const d = htfDirection({ h1: up, h4: up, d1: up }, 'BUY');
  assert.deepEqual(d.scored, ['D1', 'H4', 'H1']);
  assert.equal(d.d1, 'with');
  const partial = htfDirection({ h1: up }, 'BUY');
  assert.deepEqual(partial.scored, ['H1']);
  assert.equal(partial.d1, 'flat');
});

ok('quality: aligned uptrend scores direction 2 and passes; threshold is a parameter', () => {
  const up = trendBars(1.08, 0.0004);
  const q = scoreSetup({ side: 'BUY', riskPips: 10, bars: { h1: up, h4: up, d1: up }, pipSize: PIP, now: lagos(12), options: INTEL });
  assert.equal(q.directionPoints, 2);
  assert.ok(q.qualityScore >= INTEL.minQualityScore, JSON.stringify(q.components));
  assert.equal(q.passes, true);
  const strict = scoreSetup({ side: 'BUY', riskPips: 10, bars: { h1: up, h4: up, d1: up }, pipSize: PIP, now: lagos(12), options: { ...INTEL, minQualityScore: 6 } });
  // 6/6 needs every point; a 10p risk on a 10p ATR passes risk, session, vol, moving = 6 only if direction is 2.
  assert.equal(strict.qualityScore, 6);
  assert.equal(strict.passes, true);
});

// --- Hard no-counter-trend rule -------------------------------------------

function h1History(endMs: number, count: number, close = 1.1, halfRange = 0.0005): Bar[] {
  return Array.from({ length: count }, (_, i) => ({
    time: endMs - (count - i) * 3_600_000,
    open: close, high: close + halfRange, low: close - halfRange, close,
  }));
}

function londonBars(h1?: Bar[]): { m15: Bar[]; h1: Bar[] } {
  const half = 0.0015;
  const m15: Bar[] = [];
  for (let i = 0; i < 8; i++) {
    m15.push({ time: lagos(9) + i * 900_000, open: 1.1, high: 1.1 + half, low: 1.1 - half, close: 1.1 });
  }
  m15.push({ time: lagos(11), open: 1.101, high: 1.103, low: 1.101, close: 1.1025 });
  m15.push({ time: lagos(11, 15), open: 1.1012, high: 1.1022, low: 1.1014, close: 1.102 });
  return { m15, h1: h1 ?? h1History(lagos(11), 30) };
}

ok('hard rule: a BUY is rejected when ANY timeframe trends down (counter-trend)', () => {
  // S/R off here: this test isolates the direction gate (the level check
  // runs first and would block on these synthetic bars instead).
  const noSr: IntelligenceOptions = { ...INTEL, supportResistance: false };
  const down = trendBars(1.12, -0.0004);
  const diag = emptyStrategyDiagnostics();
  const ev = evaluateLondonBreakout('EURUSD', londonBars(down), PIP, lagos(11, 30), { diagnostics: diag, intelligence: noSr });
  assert.equal(ev.signal, null);
  assert.equal(diag.directionBlocked, 1);
  assert.match(ev.reasons.join(' '), /counter-trend/);
});

ok('hard rule: the same breakout fires when all timeframes align up', () => {
  const noSr: IntelligenceOptions = { ...INTEL, supportResistance: false };
  const up = trendBars(1.08, 0.0004);
  const diag = emptyStrategyDiagnostics();
  const ev = evaluateLondonBreakout('EURUSD', { m15: londonBars().m15, h1: up, h4: up, d1: up }, PIP, lagos(11, 30), { diagnostics: diag, intelligence: noSr });
  assert.ok(ev.signal, ev.reasons.join('; '));
  assert.equal(ev.signal?.side, 'BUY');
  assert.equal(diag.fired, 1);
});

ok('hard rule: without the upgrade the same counter-trend breakout still fires (old rules untouched)', () => {
  const down = trendBars(1.12, -0.0004);
  const diag = emptyStrategyDiagnostics();
  const ev = evaluateLondonBreakout('EURUSD', londonBars(down), PIP, lagos(11, 30), { diagnostics: diag });
  assert.ok(ev.signal, 'plain fixed rules must not gain the new gate');
  assert.equal(diag.directionBlocked, 0);
});

ok('hard rule: mean reversion fading a falling H1 is counter-trend and blocked', () => {
  const closes = [
    ...Array.from({ length: 78 }, (_, i) => 1.1 + 0.001 * Math.sin((i / 6) * Math.PI * 2)),
    1.095, 1.097,
  ];
  const h1 = closes.map((c, i) => ({
    time: lagos(12) - (closes.length - i) * 3_600_000,
    open: c, high: c + 0.0003, low: c - 0.0003, close: c,
  }));
  const diag = emptyStrategyDiagnostics();
  const ev = evaluateRangeMeanReversion('EURUSD', { m15: [], h1 }, PIP, lagos(12), { diagnostics: diag, intelligence: { ...INTEL, supportResistance: false } });
  assert.equal(ev.signal, null);
  assert.equal(diag.directionBlocked, 1);
});

// --- Support / resistance -------------------------------------------------

function srBars(resistanceHigh = 1.098): Bar[] {
  // Flat 1.0960 bars; two swing lows at 1.0950/1.0952 (support, 2 touches),
  // one swing high at `resistanceHigh` (resistance).
  const bars: Bar[] = [];
  for (let i = 0; i < 30; i++) {
    bars.push({ time: lagos(12) - (30 - i) * 3_600_000, open: 1.096, high: 1.0965, low: 1.0955, close: 1.096 });
  }
  (bars[10] as Bar).low = 1.095;
  (bars[20] as Bar).low = 1.0952;
  (bars[15] as Bar).high = resistanceHigh;
  return bars;
}

ok('S/R: swing levels are detected, clustered, and counted by touches', () => {
  const levels = findSwingLevels(srBars(), PIP);
  const support = levels.find((l) => l.kind === 'support');
  const resistance = levels.find((l) => l.kind === 'resistance');
  assert.ok(support, JSON.stringify(levels));
  assert.ok(Math.abs((support as { price: number }).price - 1.095) < 1e-9);
  assert.ok((support as { touches: number }).touches >= 2);
  assert.ok(resistance, JSON.stringify(levels));
  assert.ok(Math.abs((resistance as { price: number }).price - 1.098) < 1e-9);
});

ok('S/R: entry near a tested level passes; stop moves beyond the invalidating level', () => {
  // Resistance far away (1.1020) so the 2R target has room; the near-resistance
  // fixture would block the target instead — that case has its own test below.
  const bars = { h1: srBars(1.102) };
  const r = applySupportResistance({ side: 'BUY', entry: 1.096, stopLoss: 1.0949, riskPips: 11, rrTarget: 2, bars, pipSize: PIP, options: INTEL });
  assert.equal(r.blocked, null);
  assert.ok(r.entryLevel && r.entryLevel.kind === 'support');
  // Stop was above the support minus buffer (1.0950 - 2p = 1.0948): moved beyond it.
  assert.ok(Math.abs(r.stopLoss - 1.0948) < 1e-9, `stop ${r.stopLoss}`);
  assert.ok(Math.abs(r.riskPips - 12) < 1e-9, `risk ${r.riskPips}`);
  assert.ok(Math.abs(r.takeProfit - 1.0984) < 1e-9, `tp ${r.takeProfit}`);
});

ok('S/R: entry far from any level is blocked and names the nearest level', () => {
  const r = applySupportResistance({ side: 'BUY', entry: 1.09, stopLoss: 1.088, riskPips: 20, rrTarget: 2, bars: { h1: srBars() }, pipSize: PIP, options: INTEL });
  assert.ok(r.blocked, 'expected a block');
  assert.match(r.blocked as string, /no support\/resistance level within 15p/);
  assert.match(r.blocked as string, /1\.095/);
});

ok('S/R: a 2R target running into the opposing level is blocked', () => {
  const r = applySupportResistance({ side: 'BUY', entry: 1.096, stopLoss: 1.094, riskPips: 20, rrTarget: 2, bars: { h1: srBars() }, pipSize: PIP, options: INTEL });
  assert.ok(r.blocked, 'expected a block');
  assert.match(r.blocked as string, /runs into resistance 1\.098/);
});

ok('S/R: quality score gives the point only for a tested (>=2 touches) level', () => {
  const up = trendBars(1.08, 0.0004);
  const tested = scoreSetup({ side: 'BUY', riskPips: 10, bars: { h1: up, h4: up, d1: up }, pipSize: PIP, now: lagos(12), options: INTEL, sr: { entryLevel: { price: 1.095, kind: 'support', touches: 3, lastTime: lagos(12) } } });
  const single = scoreSetup({ side: 'BUY', riskPips: 10, bars: { h1: up, h4: up, d1: up }, pipSize: PIP, now: lagos(12), options: INTEL, sr: { entryLevel: { price: 1.095, kind: 'support', touches: 1, lastTime: lagos(12) } } });
  const srComp = (q: ReturnType<typeof scoreSetup>) => q.components.find((c) => c.label.startsWith('S/R'));
  assert.equal(srComp(tested)?.points, 1);
  assert.equal(srComp(single)?.points, 0);
  assert.equal(tested.maxQuality, 6);
});

// --- Trade management -----------------------------------------------------

const basePos = {
  side: 'BUY' as const, entry: 1.1, stopLoss: 1.098, takeProfit: 1.104,
  riskPips: 20, pipSize: PIP, bestFavourable: 1.1,
};

ok('management: 1R in favour moves the stop to breakeven, never wider', () => {
  const a = manageOpenPosition({ position: { ...basePos, bestFavourable: 1.102 }, symbol: 'EURUSD', now: lagos(12), options: INTEL, eventsKnown: false });
  assert.equal(a.type, 'moveStop');
  if (a.type === 'moveStop') assert.ok(Math.abs(a.stopLoss - 1.1) < 1e-9);
  const hold = manageOpenPosition({ position: { ...basePos, bestFavourable: 1.1005 }, symbol: 'EURUSD', now: lagos(12), options: INTEL, eventsKnown: false });
  assert.equal(hold.type, 'hold');
});

ok('management: 1.5R in favour trails the stop behind the best extreme', () => {
  const a = manageOpenPosition({ position: { ...basePos, bestFavourable: 1.103 }, symbol: 'EURUSD', now: lagos(12), options: INTEL, eventsKnown: false });
  assert.equal(a.type, 'moveStop');
  if (a.type === 'moveStop') assert.ok(Math.abs(a.stopLoss - 1.102) < 1e-9, `trailing stop ${a.stopLoss}`);
});

ok('management: H4+D1 flipping against the position closes it early (counter-trend)', () => {
  const down = trendBars(1.12, -0.0004);
  const a = manageOpenPosition({ position: { ...basePos, bestFavourable: 1.1005 }, symbol: 'EURUSD', now: lagos(12), h4: down, d1: down, options: INTEL, eventsKnown: false });
  assert.equal(a.type, 'close');
  if (a.type === 'close') assert.equal(a.reason, 'trendFlip');
  // H1 alone flipping is noise: no close.
  const h1Only = manageOpenPosition({ position: { ...basePos, bestFavourable: 1.1005 }, symbol: 'EURUSD', now: lagos(12), h1: down, options: INTEL, eventsKnown: false });
  assert.equal(h1Only.type, 'hold');
});

ok('management: imminent high-impact news closes; unknown calendar never guesses', () => {
  const event = { time: lagos(12, 10), currency: 'USD', impact: 'high', title: 'CPI m/m' };
  const a = manageOpenPosition({ position: { ...basePos, bestFavourable: 1.1005 }, symbol: 'EURUSD', now: lagos(12), events: [event], eventsKnown: true, options: INTEL });
  assert.equal(a.type, 'close');
  if (a.type === 'close') assert.equal(a.reason, 'newsClose');
  const unknown = manageOpenPosition({ position: { ...basePos, bestFavourable: 1.1005 }, symbol: 'EURUSD', now: lagos(12), events: [event], eventsKnown: false, options: INTEL });
  assert.equal(unknown.type, 'hold');
});

// --- Backtest modelling ---------------------------------------------------

function londonDayM15(): Bar[] {
  const { m15 } = londonBars();
  for (let t = lagos(11, 30); t < lagos(21); t += 900_000) {
    m15.push({ time: t, open: 1.1022, high: 1.1026, low: 1.1018, close: 1.1023 });
  }
  return m15;
}

ok('backtest: intelligence S/R blocks the synthetic London day at the opposing level (0 trades, levelBlocked)', () => {
  const result = runMandateBacktest({
    symbol: 'EURUSD', m15Bars: londonDayM15(), strategy: 'london_breakout',
    spreadPips: 1, holdoutDays: 0, events: [], intelligence: INTEL,
  });
  assert.equal(result.metrics.trades, 0, JSON.stringify(result.trades));
  assert.ok(result.strategyDiagnostics.levelBlocked >= 1, JSON.stringify(result.strategyDiagnostics));
  assert.ok(result.notes.some((x) => /Intelligence upgrade enabled/.test(x)));
});

ok('backtest: intelligence without S/R and a 0 quality threshold models management and still trades once', () => {
  const noSr: IntelligenceOptions = { ...INTEL, supportResistance: false, minQualityScore: 0 };
  const result = runMandateBacktest({
    symbol: 'EURUSD', m15Bars: londonDayM15(), strategy: 'london_breakout',
    spreadPips: 1, holdoutDays: 0, events: [], intelligence: noSr,
  });
  assert.equal(result.metrics.trades, 1, JSON.stringify(result.strategyDiagnostics));
  assert.equal(result.trades[0]?.exitReason, 'sessionClose');
  assert.deepEqual(result.managementExits, { breakeven: 0, trailing: 0, trendFlip: 0, newsClose: 0 });
  assert.deepEqual(result.intelligenceSkips, { direction: 0, quality: 0 });
});

ok('backtest: without intelligence the same day trades once (old behaviour unchanged)', () => {
  const result = runMandateBacktest({
    symbol: 'EURUSD', m15Bars: londonDayM15(), strategy: 'london_breakout',
    spreadPips: 1, holdoutDays: 0, events: [],
  });
  assert.equal(result.metrics.trades, 1);
  assert.equal(result.intelligenceSkips.direction, 0);
});

// --- Daily summary ----------------------------------------------------------

ok('daily summary: skip reasons categorise, counter-trend and level named exactly', () => {
  assert.equal(categorizeSkip('mandate_order: range_mean_reversion BUY AUDUSD @ 0.65').category, 'traded');
  assert.equal(categorizeSkip('mandate_wait: spread 1.4p above p90 1.1p').category, 'spread');
  assert.equal(categorizeSkip('mandate_wait: high-impact news blackout').category, 'news');
  assert.equal(categorizeSkip('mandate_wait: intelligence: counter-trend — H1 against the trade (D1 flat / H4 flat / H1 against); buy only in an uptrend').category, 'counter-trend');
  assert.equal(categorizeSkip('mandate_wait: intelligence: no support/resistance level within 15p of entry 1.09000 (nearest support 1.09500, 50.0p away)').category, 'level');
  assert.equal(categorizeSkip('mandate_wait: intelligence: quality 2/6 below 3').category, 'quality');
  assert.equal(categorizeSkip('mandate_wait: no Bollinger/RSI extreme').category, 'no-setup');
  assert.equal(categorizeSkip(null).category, 'idle');
  assert.equal(categorizeSkip('something unrecognised').category, 'other');
});

ok('daily summary: today\'s closed trades aggregate, open trades counted separately', () => {
  const mk = (over: Partial<Trade>): Trade => ({
    id: 't', user_id: 'u', strategy_id: null, broker_order_id: null, broker_position_id: null,
    symbol: 'EURUSD', side: 'BUY', volume_units: 1000, entry_price: 1.1, exit_price: null,
    stop_loss_pips: null, take_profit_pips: null, pnl: null, status: 'closed',
    environment: 'demo', error_message: null, opened_at: null, closed_at: null, created_at: '',
    ...over,
  });
  const todayIso = new Date(lagos(12)).toISOString();
  const yesterdayIso = new Date(lagos(12, 0, 13)).toISOString();
  const stats = summarizeDay([
    mk({ id: 'a', pnl: 4, closed_at: todayIso }),
    mk({ id: 'b', pnl: -2, closed_at: todayIso }),
    mk({ id: 'c', pnl: 10, closed_at: yesterdayIso }),
    mk({ id: 'd', status: 'open', pnl: null, closed_at: null }),
  ], lagos(15));
  assert.deepEqual(stats, { trades: 2, wins: 1, losses: 1, realisedPnlUsd: 2, openCount: 1 });
});

console.log(`\n${n} checks passed`);
