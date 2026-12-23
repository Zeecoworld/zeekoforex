/**
 * Self-test for the 3 strategies + backtest integration (synthetic data).
 * London breakout with retest, range mean reversion (BB+RSI, ADX filter),
 * trend pullback (EMA trend on D1+H4, H1 EMA pullback, M15 confirmation),
 * session windows, RR gate, one-trade-per-day, flat-by-21:00.
 */
import assert from 'node:assert/strict';
import type { Bar } from '../netlify/lib/bars';
import {
  emaLast,
  emptyStrategyDiagnostics,
  evaluateLondonBreakout,
  evaluateRangeMeanReversion,
  evaluateTrendPullback,
  strategyFromParameters,
  validateStrategyParams,
} from '../netlify/lib/two-strategies';
import { runMandateBacktest } from '../netlify/lib/mandate-backtest';

let n = 0;
const ok = (name: string, fn: () => void): void => { fn(); n++; console.log('  ok  ', name); };
const PIP = 0.0001;
// Monday 2026-12-14. Lagos = UTC+1, so 09:00 Lagos = 08:00 UTC.
const lagos = (h: number, m = 0, day = 14): number => Date.UTC(2026, 11, day, h - 1, m);

function h1History(endMs: number, count: number, close = 1.1, halfRange = 0.0005): Bar[] {
  return Array.from({ length: count }, (_, i) => ({
    time: endMs - (count - i) * 3_600_000,
    open: close, high: close + halfRange, low: close - halfRange, close,
  }));
}

/** London day: 09-11 Lagos range 1.0985-1.1015 (30p), breakout, retest. */
function londonBars(opts: { rangeHalf?: number; breakout?: boolean; retest?: boolean; invalidate?: boolean } = {}): { m15: Bar[]; h1: Bar[] } {
  const half = opts.rangeHalf ?? 0.0015;
  const m15: Bar[] = [];
  for (let i = 0; i < 8; i++) {
    m15.push({ time: lagos(9) + i * 900_000, open: 1.1, high: 1.1 + half, low: 1.1 - half, close: 1.1 });
  }
  if (opts.breakout !== false) {
    // 11:00 Lagos breakout close above range high + 2p
    m15.push({ time: lagos(11), open: 1.101, high: 1.103, low: 1.101, close: 1.1025 });
  }
  if (opts.invalidate) {
    m15.push({ time: lagos(11, 15), open: 1.102, high: 1.1022, low: 1.1005, close: 1.1008 });
  } else if (opts.retest !== false) {
    // 11:15 retest: dips to edge, closes back above, directional
    m15.push({ time: lagos(11, 15), open: 1.1012, high: 1.1022, low: 1.1014, close: 1.102 });
  }
  return { m15, h1: h1History(lagos(11), 30) };
}

ok('london: breakout + retest fires long, RR exactly 2, stop beyond retest low', () => {
  const diag = emptyStrategyDiagnostics();
  const ev = evaluateLondonBreakout('EURUSD', londonBars(), PIP, lagos(11, 30), { diagnostics: diag });
  assert.ok(ev.signal, ev.reasons.join('; '));
  assert.equal(ev.signal?.side, 'BUY');
  assert.equal(ev.signal?.strategy, 'london_breakout');
  assert.ok(Math.abs((ev.signal?.rr ?? 0) - 2) < 1e-9);
  assert.ok((ev.signal?.stopLoss ?? 0) < (ev.signal?.entry ?? 0));
  assert.equal(diag.fired, 1);
});

ok('london: outside entry window blocked (10:30 and 17:00 Lagos)', () => {
  assert.equal(evaluateLondonBreakout('EURUSD', londonBars(), PIP, lagos(10, 30)).signal, null);
  const diag = emptyStrategyDiagnostics();
  assert.equal(evaluateLondonBreakout('EURUSD', londonBars(), PIP, lagos(17), { diagnostics: diag }).signal, null);
  assert.equal(diag.outsideWindow, 1);
});

ok('london: narrow range rejected, no-breakout and invalidated counted', () => {
  const narrow = emptyStrategyDiagnostics();
  assert.equal(evaluateLondonBreakout('EURUSD', londonBars({ rangeHalf: 0.0002 }), PIP, lagos(11, 30), { diagnostics: narrow }).signal, null);
  assert.equal(narrow.rangeTooNarrow, 1);
  const noBo = emptyStrategyDiagnostics();
  assert.equal(evaluateLondonBreakout('EURUSD', londonBars({ breakout: false, retest: false }), PIP, lagos(11, 30), { diagnostics: noBo }).signal, null);
  assert.equal(noBo.noBreakout, 1);
  const inv = emptyStrategyDiagnostics();
  assert.equal(evaluateLondonBreakout('EURUSD', londonBars({ invalidate: true }), PIP, lagos(11, 30), { diagnostics: inv }).signal, null);
  assert.equal(inv.invalidated, 1);
});

ok('london: breakout without retest does not chase', () => {
  const diag = emptyStrategyDiagnostics();
  const ev = evaluateLondonBreakout('EURUSD', londonBars({ retest: false }), PIP, lagos(11, 15), { diagnostics: diag });
  assert.equal(ev.signal, null);
  assert.equal(diag.breakoutNoRetest, 1);
});

/** Mean-reversion H1 bars ending at Monday 12:00 Lagos close. */
function meanRevBars(closes: number[]): Bar[] {
  const endClose = lagos(12);
  return closes.map((c, i) => ({
    time: endClose - (closes.length - i) * 3_600_000,
    open: c, high: c + 0.0003, low: c - 0.0003, close: c,
  }));
}
const rangeCloses = (): number[] => [
  ...Array.from({ length: 78 }, (_, i) => 1.1 + 0.001 * Math.sin((i / 6) * Math.PI * 2)),
  1.095, // prior H1: below lower band, RSI extreme
  1.097, // last H1: back inside band, RSI turning
];

ok('mean reversion: range + BB/RSI extreme + re-entry fires, RR 2 inside opposite band', () => {
  const diag = emptyStrategyDiagnostics();
  const ev = evaluateRangeMeanReversion('EURUSD', { m15: [], h1: meanRevBars(rangeCloses()) }, PIP, lagos(12), { diagnostics: diag });
  assert.ok(ev.signal, ev.reasons.join('; '));
  assert.equal(ev.signal?.side, 'BUY');
  assert.ok(Math.abs((ev.signal?.rr ?? 0) - 2) < 1e-9);
  assert.equal(diag.fired, 1);
});

ok('mean reversion: ADX trend filter blocks in a strong trend', () => {
  const diag = emptyStrategyDiagnostics();
  const trend = [...Array.from({ length: 78 }, (_, i) => 1.08 + i * 0.0004), 1.105, 1.108];
  const ev = evaluateRangeMeanReversion('EURUSD', { m15: [], h1: meanRevBars(trend) }, PIP, lagos(12), { diagnostics: diag });
  assert.equal(ev.signal, null);
  assert.equal(diag.trendBlocked, 1);
});

ok('mean reversion: RR gate skips when 2R exits the opposite band', () => {
  const diag = emptyStrategyDiagnostics();
  const flat = [...Array.from({ length: 78 }, (_, i) => 1.1 + (i % 2 ? 0.0002 : -0.0002)), 1.096, 1.0985];
  const ev = evaluateRangeMeanReversion('EURUSD', { m15: [], h1: meanRevBars(flat) }, PIP, lagos(12), { diagnostics: diag });
  assert.equal(ev.signal, null);
  assert.equal(diag.rrBlocked, 1);
});

ok('mean reversion: H1-close only and entry cutoff 19:30 Lagos', () => {
  assert.equal(evaluateRangeMeanReversion('EURUSD', { m15: [], h1: meanRevBars(rangeCloses()) }, PIP, lagos(12, 30)).signal, null);
  assert.equal(evaluateRangeMeanReversion('EURUSD', { m15: [], h1: meanRevBars(rangeCloses()) }, PIP, lagos(20)).signal, null);
});

ok('strategyFromParameters: only two_strategy parameters resolve', () => {
  assert.equal(strategyFromParameters({ mode: 'two_strategy', strategy: 'london_breakout' }), 'london_breakout');
  assert.equal(strategyFromParameters({ mode: 'two_strategy', strategy: 'trend_pullback' }), 'trend_pullback');
  assert.equal(strategyFromParameters({ mode: 'model_ab', models: ['A', 'B'] }), null);
  assert.equal(strategyFromParameters(null), null);
});

// ---------------------------------------------------------------------------
// 3. Trend pullback (EMA trend on D1+H4, H1 EMA pullback, M15 confirmation)
// ---------------------------------------------------------------------------

/** Rising/falling closes: EMA(fast) > EMA(slow) on an up series, reverse on a down one. */
function trendBars(direction: 'up' | 'down', count: number, start: number, step: number): Bar[] {
  return Array.from({ length: count }, (_, i) => {
    const close = direction === 'up' ? start + i * step : start - i * step;
    return { time: lagos(12) - (count - i) * 3_600_000, open: close, high: close + 0.0002, low: close - 0.0002, close };
  });
}

/** H1 bars for the long pullback: flat, then a rise, then a dip to the EMA zone and back above it. */
function pullbackH1Long(): Bar[] {
  const closes: number[] = [...Array.from({ length: 60 }, () => 1.1)];
  for (let i = 1; i <= 14; i++) closes.push(1.1 + i * 0.0005);
  closes.push(1.106, 1.105, 1.1045, 1.1055, 1.1065, 1.1075);
  const lows = [...Array.from({ length: 74 }, () => 1.0998), 1.1058, 1.1048, 1.1043, 1.1053, 1.1063, 1.1073];
  return closes.map((c, i) => ({
    time: lagos(12) - (closes.length - i) * 3_600_000,
    open: c, high: c + 0.0002, low: lows[i] as number, close: c,
  }));
}

/** H1 bars for the short pullback: flat, then a fall, then a bounce to the EMA zone and back below it. */
function pullbackH1Short(): Bar[] {
  const closes: number[] = [...Array.from({ length: 60 }, () => 1.1)];
  for (let i = 1; i <= 14; i++) closes.push(1.1 - i * 0.0005);
  closes.push(1.094, 1.095, 1.0955, 1.0945, 1.0935, 1.0925);
  const highs = [...Array.from({ length: 74 }, () => 1.1002), 1.0942, 1.0952, 1.0957, 1.0947, 1.0937, 1.0927];
  return closes.map((c, i) => ({
    time: lagos(12) - (closes.length - i) * 3_600_000,
    open: c, high: highs[i] as number, low: c - 0.0002, close: c,
  }));
}

function pullbackBars(opts: { direction?: 'long' | 'short'; h4Up?: boolean; d1Up?: boolean; m15Confirm?: boolean; pullback?: boolean } = {}): { m15: Bar[]; h1: Bar[]; h4: Bar[]; d1: Bar[] } {
  const long = (opts.direction ?? 'long') === 'long';
  const h1 = long ? pullbackH1Long() : pullbackH1Short();
  if (opts.pullback === false) {
    // No pullback: last 6 H1 bars jump far above (long) / below (short) the EMA zone.
    for (let i = 0; i < 6; i++) {
      const b = h1[h1.length - 6 + i] as Bar;
      const jump = long ? 1.12 : 1.08;
      b.open = jump; b.high = jump + 0.0002; b.low = jump - 0.0005; b.close = jump;
    }
  }
  const m15Close = long ? 1.108 : 1.092;
  const m15Open = opts.m15Confirm === false ? (long ? 1.1085 : 1.0915) : (long ? 1.107 : 1.093);
  return {
    m15: [{ time: lagos(11, 45), open: m15Open, high: Math.max(m15Open, m15Close) + 0.0001, low: Math.min(m15Open, m15Close) - 0.0001, close: m15Close }],
    h1,
    h4: trendBars(opts.h4Up === false ? 'down' : 'up', 70, 1.09, 0.0002),
    d1: trendBars(opts.d1Up === false ? 'down' : 'up', 60, 1.08, 0.0003),
  };
}

ok('emaLast: SMA seed then standard EMA; null until warmed up', () => {
  assert.equal(emaLast([1, 2, 3], 5), null);
  assert.equal(emaLast([1, 1, 1, 1], 4), 1);
  const rising = emaLast([1, 2, 3, 4, 5, 6], 3);
  assert.ok(rising !== null && rising > 3 && rising < 6);
});

ok('trend pullback: aligned uptrend + H1 pullback + M15 confirmation fires LONG, RR exactly 2, stop beyond pullback low', () => {
  const diag = emptyStrategyDiagnostics();
  const ev = evaluateTrendPullback('EURUSD', pullbackBars(), PIP, lagos(12), { diagnostics: diag });
  assert.ok(ev.signal, ev.reasons.join('; '));
  assert.equal(ev.signal?.side, 'BUY');
  assert.equal(ev.signal?.strategy, 'trend_pullback');
  assert.ok(Math.abs((ev.signal?.rr ?? 0) - 2) < 1e-9);
  assert.equal(ev.signal?.entry, 1.108);
  // Stop = pullback low 1.1043 - 2p buffer.
  assert.ok(Math.abs((ev.signal?.stopLoss ?? 0) - 1.1041) < 1e-9, `stop ${ev.signal?.stopLoss}`);
  assert.ok(Math.abs((ev.signal?.riskPips ?? 0) - 39) < 1e-9, `riskPips ${ev.signal?.riskPips}`);
  assert.equal(diag.fired, 1);
});

ok('trend pullback: aligned downtrend mirror fires SHORT, stop beyond pullback high', () => {
  const diag = emptyStrategyDiagnostics();
  const ev = evaluateTrendPullback('EURUSD', pullbackBars({ direction: 'short', h4Up: false, d1Up: false }), PIP, lagos(12), { diagnostics: diag });
  assert.ok(ev.signal, ev.reasons.join('; '));
  assert.equal(ev.signal?.side, 'SELL');
  assert.equal(ev.signal?.strategy, 'trend_pullback');
  assert.ok(Math.abs((ev.signal?.rr ?? 0) - 2) < 1e-9);
  assert.equal(ev.signal?.entry, 1.092);
  // Stop = pullback high 1.0957 + 2p buffer.
  assert.ok(Math.abs((ev.signal?.stopLoss ?? 0) - 1.0959) < 1e-9, `stop ${ev.signal?.stopLoss}`);
  assert.equal(diag.fired, 1);
});

ok('trend pullback: H4/D1 disagreement blocks (trendBlocked)', () => {
  const diag = emptyStrategyDiagnostics();
  const ev = evaluateTrendPullback('EURUSD', pullbackBars({ d1Up: false }), PIP, lagos(12), { diagnostics: diag });
  assert.equal(ev.signal, null);
  assert.equal(diag.trendBlocked, 1);
});

ok('trend pullback: no pullback to the H1 EMA blocks (noPullback)', () => {
  const diag = emptyStrategyDiagnostics();
  const ev = evaluateTrendPullback('EURUSD', pullbackBars({ pullback: false }), PIP, lagos(12), { diagnostics: diag });
  assert.equal(ev.signal, null);
  assert.equal(diag.noPullback, 1);
});

ok('trend pullback: pullback without M15 confirmation blocks (noConfirmation)', () => {
  const diag = emptyStrategyDiagnostics();
  const ev = evaluateTrendPullback('EURUSD', pullbackBars({ m15Confirm: false }), PIP, lagos(12), { diagnostics: diag });
  assert.equal(ev.signal, null);
  assert.equal(diag.noConfirmation, 1);
});

ok('trend pullback: entry cutoff 19:30 Lagos', () => {
  assert.equal(evaluateTrendPullback('EURUSD', pullbackBars(), PIP, lagos(20)).signal, null);
});

ok('validateStrategyParams: rejects trendEmaSlow <= trendEmaFast', () => {
  assert.equal(validateStrategyParams({ trendEmaSlow: 20, trendEmaFast: 20 }).ok, false);
  assert.equal(validateStrategyParams({ trendEmaSlow: 10, trendEmaFast: 30 }).ok, false);
  const good = validateStrategyParams({ trendEmaFast: 10, trendEmaSlow: 30 });
  assert.equal(good.ok, true);
  if (good.ok) assert.equal(good.params.trendEmaSlow, 30);
});

ok('backtest: trend pullback day trades once, perStrategy reconciles', () => {
  // The sim resamples H4/D1 from M15, so the fixture must build the
  // trend in M15: 54 flat days, one rising day (sets the D1/H4 EMA
  // uptrend on closed bars), then a pullback day that dips to the H1
  // EMA zone and recovers. Final day = Monday 2026-12-14.
  const DAY_MS = 86_400_000;
  const finalDayStart = Date.UTC(2026, 11, 14);
  const dayStarts: number[] = [];
  let dd = finalDayStart;
  while (dayStarts.length < 56) {
    const wd = new Date(dd).getUTCDay();
    if (wd !== 0 && wd !== 6) dayStarts.unshift(dd);
    dd -= DAY_MS;
  }
  const closeAt = (dayIdx: number, mins: number): number => {
    if (dayIdx < 54) return 1.1;
    if (dayIdx === 54) return 1.1 + (mins / 720) * 0.01; // trend day: rise to 1.1100
    const hour = Math.floor(mins / 60);
    const h1Close = [1.11, 1.11, 1.11, 1.109, 1.108, 1.1072, 1.1075, 1.1085, 1.1095, 1.1095, 1.1095, 1.1095][hour] as number;
    // Rise slightly within the hour so each M15 bar closes above its open.
    return h1Close - 0.0003 + ((mins % 60) / 15) * 0.0001;
  };
  const closes: number[] = [];
  for (let dayIdx = 0; dayIdx < 56; dayIdx++) {
    for (let m = 0; m < 720; m += 15) closes.push(closeAt(dayIdx, m));
  }
  const m15: Bar[] = [];
  let idx = 0;
  for (let dayIdx = 0; dayIdx < 56; dayIdx++) {
    const ds = dayStarts[dayIdx] as number;
    for (let m = 0; m < 720; m += 15) {
      const c = closes[idx] as number;
      const prev = idx > 0 ? (closes[idx - 1] as number) : c;
      let low = c - 0.0002;
      if (dayIdx === 55 && m >= 300 && m < 420) low = c - 0.0005;
      m15.push({ time: ds + (8 * 60 + m) * 60_000, open: prev, high: Math.max(prev, c) + 0.0002, low: Math.min(prev, low), close: c });
      idx++;
    }
  }
  const result = runMandateBacktest({
    symbol: 'EURUSD', m15Bars: m15, strategy: 'trend_pullback',
    spreadPips: 1, holdoutDays: 0, events: [],
  });
  assert.equal(result.strategy, 'trend_pullback');
  assert.equal(result.metrics.trades, 1, JSON.stringify(result.strategyDiagnostics));
  assert.equal(result.trades[0]?.strategy, 'trend_pullback');
  assert.equal(result.trades[0]?.side, 'BUY');
  assert.equal(result.trades[0]?.exitReason, 'takeProfit');
  assert.equal(result.trades[0]?.riskPips, 10);
  assert.equal(result.perStrategy.trend_pullback.trades, 1);
  assert.equal(result.perStrategy.london_breakout.trades, 0);
  assert.equal(result.perStrategy.range_mean_reversion.trades, 0);
  assert.equal(result.pendingPlaced, 0);
});

ok('backtest: london day trades once, flat by 21:00, diagnostics reconcile', () => {
  const { m15 } = londonBars();
  // Continue the day: drift up, never hit TP/SL, session close at 21:00.
  for (let t = lagos(11, 30); t < lagos(21); t += 900_000) {
    m15.push({ time: t, open: 1.1022, high: 1.1026, low: 1.1018, close: 1.1023 });
  }
  const result = runMandateBacktest({
    symbol: 'EURUSD', m15Bars: m15, strategy: 'london_breakout',
    spreadPips: 1, holdoutDays: 0, events: [],
  });
  assert.equal(result.strategy, 'london_breakout');
  assert.equal(result.metrics.trades, 1, JSON.stringify(result.strategyDiagnostics));
  assert.equal(result.trades[0]?.exitReason, 'sessionClose');
  assert.equal(result.perStrategy.london_breakout.trades, 1);
  assert.equal(result.perStrategy.range_mean_reversion.trades, 0);
  assert.equal(result.pendingPlaced, 0);
});

console.log(`\n${n} checks passed`);
