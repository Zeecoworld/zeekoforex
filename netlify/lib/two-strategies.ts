/**
 * The selectable strategies (Isaac, 2026-12-17: "just 2
 * strategies, keep it simpler" after Model A/B v1-v3 all failed their
 * one-shot backtests; a third, trend_pullback, was added 2026-12-23 at
 * his request so discovery could search it). All are intraday, fit Lagos
 * 09:00-21:00, flat by 21:00, one trade per pair per day, RR >= 1:2,
 * market entries only (next-bar fill in backtest) — no pending orders,
 * so no pending-expiry path is needed for these strategies.
 *
 * 1. london_breakout — London session opening-range breakout with retest:
 *    range = 09:00-11:00 Lagos M15 bars; first M15 close beyond the range
 *    (+2p buffer) after 11:00; entry only on a retest bar that dips back
 *    to the range edge and closes back outside it, within 8 M15 bars of
 *    the breakout and by 16:00 Lagos. No chase: if price runs a full
 *    range width without retesting, or closes back inside the range,
 *    the setup is dead for the day. Range width must be sane vs H1 ATR.
 *    Stop beyond the retest low, target exactly 2R.
 * 2. range_mean_reversion — Bollinger Band (20,2) + RSI(14) on H1, ONLY
 *    when ADX(14) < 20 (no strong trend): prior H1 close outside the
 *    band with RSI extreme (<30 / >70), last H1 close back inside the
 *    band with RSI turning (extreme on either of the prior 2 H1 bars).
 *    Target = exactly 2R (through the middle
 *    band); if 2R would reach beyond the OPPOSITE band the trade is
 *    SKIPPED — a target outside the range is not mean reversion, and
 *    the mandate RR>=1:2 rule is never diluted to fit the middle band
 *    (middle-band-only targets almost never pay 1:2 against a stop
 *    beyond the extreme). Stop beyond the extreme low/high.
 * 3. trend_pullback — trend-pullback continuation (added 2026-12-23):
 *    clear aligned EMA trend on D1 AND H4 (fast EMA > slow EMA on BOTH
 *    for long, fast < slow on BOTH for short), price pulls back to the
 *    H1 EMA zone within pullbackMaxDistPips, then continues — enter on
 *    an M15 confirmation close back in trend direction. Stop beyond the
 *    pullback extreme (+ buffer), target exactly 2R.
 *
 * London breakout is DEAD: it failed every backtest and discovery run.
 * FAIL = kill the strategy, do not tweak it into a pass. It stays in
 * this file only so its spent rule sets still resolve; never revive it.
 *
 * Deliberately NOT used: Donchian/Turtle breakout — it holds for days,
 * which conflicts with the no-overnight/no-weekend mandate.
 *
 * Honest note: well-known != profitable. The original sample's breakout
 * and mean-reversion pattern studies said NO EDGE (2026-12-11). These
 * are fresh FULL-TRADE tests (session/range filters, costs, risk caps,
 * sealed holdout, pooled gate), not a resurrection of those studies.
 * FAIL = kill the strategy, do not tweak it into a pass.
 *
 * Pure and deterministic: no I/O, `now` injected, closed bars only.
 * Africa/Lagos is UTC+1 year-round (no DST), which the helpers rely on.
 */
import type { Bar } from './bars';
import {
  applySupportResistance,
  scoreSetup,
  type IntelligenceOptions,
  type SetupQuality,
  type SrLevel,
} from './intelligence';

export type Side = 'BUY' | 'SELL';
export type StrategyId = 'london_breakout' | 'range_mean_reversion' | 'trend_pullback';
export const STRATEGY_IDS: StrategyId[] = ['london_breakout', 'range_mean_reversion', 'trend_pullback'];

export interface StrategyBars {
  m15: Bar[];
  h1: Bar[];
  /** Optional higher timeframes: present when the intelligence upgrade is enabled (direction filter needs them) or for trend_pullback (H4/D1 trend). */
  h4?: Bar[];
  d1?: Bar[];
}

export interface CalendarEventLike {
  time?: number;
  timeMs?: number;
  currency?: string;
  currencies?: string[];
  impact?: string;
  title?: string;
}

export interface StrategySignal {
  strategy: StrategyId;
  symbol: string;
  side: Side;
  entryType: 'market';
  entry: number;
  stopLoss: number;
  takeProfit: number;
  rr: number;
  riskPips: number;
  rewardPips: number;
  reason: string;
  zone: { low: number; high: number; kind: string; timeframe: 'M15' | 'H1' };
  createdAt: number;
}

export interface StrategyDiagnostics {
  outsideWindow: number;
  rangeMissing: number;
  rangeTooNarrow: number;
  rangeTooWide: number;
  noBreakout: number;
  breakoutNoRetest: number;
  invalidated: number;
  chased: number;
  trendBlocked: number;
  noExtreme: number;
  noReentry: number;
  /** Trend pullback: no H1 pullback to the EMA zone / no M15 confirmation close. */
  noPullback: number;
  noConfirmation: number;
  rrBlocked: number;
  riskBlocked: number;
  fired: number;
  /** Intelligence upgrade: entry blocked by HTF direction / quality score. */
  directionBlocked: number;
  qualityBlocked: number;
  /** Intelligence upgrade: entry blocked by the support/resistance checks. */
  levelBlocked: number;
}

export function emptyStrategyDiagnostics(): StrategyDiagnostics {
  return {
    outsideWindow: 0, rangeMissing: 0, rangeTooNarrow: 0, rangeTooWide: 0,
    noBreakout: 0, breakoutNoRetest: 0, invalidated: 0, chased: 0,
    trendBlocked: 0, noExtreme: 0, noReentry: 0, noPullback: 0, noConfirmation: 0, rrBlocked: 0,
    riskBlocked: 0, fired: 0, directionBlocked: 0, qualityBlocked: 0, levelBlocked: 0,
  };
}

export function summarizeStrategyDiagnostics(d: StrategyDiagnostics): string {
  const hit = (Object.entries(d) as Array<[string, number]>)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${k} ${n}`)
    .join(', ');
  return hit || 'not evaluated';
}

export interface StrategyOptions {
  events?: CalendarEventLike[];
  diagnostics?: StrategyDiagnostics;
  /** Reject inside a high-impact news blackout (live scan also gates). */
  enforceBlackout?: boolean;
  /** Tunable parameters for this evaluation. Absent = defaults (the frozen manual rules). */
  params?: Partial<StrategyParams>;
  /**
   * Intelligence upgrade (netlify/lib/intelligence.ts). Absent or
   * `enabled: false` = plain fixed-SL/TP rules, behaviour unchanged.
   * When enabled, entries also need HTF direction alignment + a quality
   * score >= minQualityScore, and the backtest/live scan manage the
   * position (breakeven / trailing / early close).
   */
  intelligence?: IntelligenceOptions;
}

export interface StrategyEvaluation {
  signal: StrategySignal | null;
  reasons: string[];
  /** Intelligence score for a fired signal (only when the upgrade is enabled). */
  intelligence?: SetupQuality;
}

// Frozen parameters (not tunable per rule set — fewer knobs, less overfitting).
export const LONDON_RANGE_START_LAGOS = 9 * 60; // 09:00
export const LONDON_RANGE_END_LAGOS = 11 * 60; // 11:00
export const LONDON_ENTRY_CUTOFF_LAGOS = 16 * 60; // retest must print by 16:00
export const MEANREV_ENTRY_CUTOFF_LAGOS = 19 * 60 + 30; // last entry 19:30, flat by 21:00
export const TRENDPULLBACK_ENTRY_CUTOFF_LAGOS = 19 * 60 + 30; // last entry 19:30, flat by 21:00
export const MIN_RISK_PIPS = 8;
export const MAX_RISK_PIPS = 50;
export const MIN_RR = 2;
export const ADX_MAX_FOR_RANGE = 20;

// ---------------------------------------------------------------------------
// Tunable parameters (for auto-discovery ONLY)
// ---------------------------------------------------------------------------
// The manual frozen rules always run on DEFAULT_STRATEGY_PARAMS — these
// values reproduce the pre-discovery behaviour exactly. Discovery varies
// them inside validateStrategyParams' ranges; nothing else may. RR target
// never goes below 2 (mandate RR >= 1:2), and the Lagos session/flat-by-
// 21:00 rules are NOT parameters — discovery cannot trade overnight or
// outside 09:00-21:00 no matter what it finds.
export interface StrategyParams {
  // London breakout
  rangeStartMin: number; rangeEndMin: number; entryCutoffMin: number;
  retestWindowBars: number; breakoutBufferPips: number;
  rangeMinAtrMult: number; rangeMaxAtrMult: number;
  minRangePips: number; maxRangePips: number;
  invalidationPips: number; chaseFrac: number;
  /** Target R multiple for BOTH strategies. Always >= 2. */
  rrTarget: number;
  // Range mean reversion
  bbPeriod: number; bbMult: number; rsiPeriod: number;
  rsiLow: number; rsiHigh: number; adxPeriod: number; adxMax: number;
  // Trend pullback (EMA trend on D1+H4, pullback to the H1 EMA, M15 confirmation)
  trendEmaFast: number; trendEmaSlow: number; pullbackEmaPeriod: number;
  pullbackMaxDistPips: number; pullbackLookbackBars: number; stopBufferPips: number;
}

export const DEFAULT_STRATEGY_PARAMS: StrategyParams = {
  rangeStartMin: 9 * 60, rangeEndMin: 11 * 60, entryCutoffMin: 16 * 60,
  retestWindowBars: 8, breakoutBufferPips: 2,
  rangeMinAtrMult: 0.8, rangeMaxAtrMult: 5,
  minRangePips: 12, maxRangePips: 80,
  invalidationPips: 3, chaseFrac: 0.5, rrTarget: 2,
  bbPeriod: 20, bbMult: 2, rsiPeriod: 14,
  rsiLow: 30, rsiHigh: 70, adxPeriod: 14, adxMax: 20,
  trendEmaFast: 20, trendEmaSlow: 50, pullbackEmaPeriod: 20,
  pullbackMaxDistPips: 5, pullbackLookbackBars: 6, stopBufferPips: 2,
};

const PARAM_RANGES: Record<keyof StrategyParams, [number, number]> = {
  rangeStartMin: [360, 660], rangeEndMin: [480, 780], entryCutoffMin: [720, 1140],
  retestWindowBars: [4, 16], breakoutBufferPips: [0, 5],
  rangeMinAtrMult: [0.3, 2], rangeMaxAtrMult: [2, 8],
  minRangePips: [5, 30], maxRangePips: [30, 150],
  invalidationPips: [1, 6], chaseFrac: [0.2, 0.8], rrTarget: [2, 3],
  bbPeriod: [10, 40], bbMult: [1, 3], rsiPeriod: [7, 28],
  rsiLow: [15, 40], rsiHigh: [60, 85], adxPeriod: [7, 28], adxMax: [10, 40],
  // trendEmaSlow max 50 is deliberate: backtest and live scan keep only
  // 60 D1 bars, so a slower EMA could never warm up on D1. Do not raise
  // the D1 cap to fit a slower EMA.
  trendEmaFast: [5, 50], trendEmaSlow: [20, 50], pullbackEmaPeriod: [5, 50],
  pullbackMaxDistPips: [0, 20], pullbackLookbackBars: [2, 24], stopBufferPips: [0, 6],
};

const INT_PARAMS: Array<keyof StrategyParams> = [
  'rangeStartMin', 'rangeEndMin', 'entryCutoffMin', 'retestWindowBars',
  'bbPeriod', 'rsiPeriod', 'adxPeriod',
  'trendEmaFast', 'trendEmaSlow', 'pullbackEmaPeriod', 'pullbackLookbackBars',
];

/** Merge partial params over defaults and check every value is in range. Unknown keys are rejected. */
export function validateStrategyParams(input: unknown): { ok: true; params: StrategyParams } | { ok: false; error: string } {
  if (input !== undefined && (input === null || typeof input !== 'object' || Array.isArray(input))) {
    return { ok: false, error: 'strategy params must be an object' };
  }
  const raw = (input ?? {}) as Record<string, unknown>;
  for (const k of Object.keys(raw)) {
    if (!(k in PARAM_RANGES)) return { ok: false, error: `unknown strategy parameter: ${k}` };
  }
  const merged = { ...DEFAULT_STRATEGY_PARAMS };
  for (const [k, v] of Object.entries(raw)) {
    const key = k as keyof StrategyParams;
    if (typeof v !== 'number' || !Number.isFinite(v)) return { ok: false, error: `strategy parameter ${k} must be a number` };
    if (INT_PARAMS.includes(key) && !Number.isInteger(v)) return { ok: false, error: `strategy parameter ${k} must be a whole number` };
    const [lo, hi] = PARAM_RANGES[key] as [number, number];
    if (v < lo || v > hi) return { ok: false, error: `strategy parameter ${k} must be between ${lo} and ${hi} (got ${v})` };
    (merged as Record<string, number>)[key] = v;
  }
  if (merged.rangeEndMin <= merged.rangeStartMin) return { ok: false, error: 'range end must be after range start' };
  if (merged.rangeMaxAtrMult <= merged.rangeMinAtrMult) return { ok: false, error: 'range max ATR multiple must exceed the min multiple' };
  if (merged.maxRangePips <= merged.minRangePips) return { ok: false, error: 'max range pips must exceed min range pips' };
  if (merged.rsiHigh <= merged.rsiLow + 20) return { ok: false, error: 'RSI high threshold must exceed the low threshold by at least 20' };
  if (merged.trendEmaSlow <= merged.trendEmaFast) return { ok: false, error: 'trend EMA slow period must exceed the fast period' };
  return { ok: true, params: merged };
}

/** Parameters stored on a rule set / strategy config. Invalid or absent -> defaults (never throws). */
export function strategyParamsFromParameters(params: unknown): StrategyParams {
  if (!params || typeof params !== 'object') return { ...DEFAULT_STRATEGY_PARAMS };
  const p = params as { params?: unknown };
  const checked = validateStrategyParams(p.params ?? {});
  return checked.ok ? checked.params : { ...DEFAULT_STRATEGY_PARAMS };
}

/** Merged params for one evaluation (defaults when opts.params is absent). */
export function paramsOf(opts: StrategyOptions): StrategyParams {
  return { ...DEFAULT_STRATEGY_PARAMS, ...(opts.params ?? {}) };
}

// ---------------------------------------------------------------------------
// Lagos clock + news blackout (moved here from the deleted Model A/B engine)
// ---------------------------------------------------------------------------

const LAGOS_OFFSET_MS = 3_600_000; // UTC+1, no DST

export function lagosParts(now: number): { weekday: number; hour: number; minute: number; year: number; month: number; day: number } {
  const d = new Date(now + LAGOS_OFFSET_MS);
  return {
    weekday: d.getUTCDay(), hour: d.getUTCHours(), minute: d.getUTCMinutes(),
    year: d.getUTCFullYear(), month: d.getUTCMonth(), day: d.getUTCDate(),
  };
}

export function lagosTimeOnDayOf(now: number, hour: number, minute = 0): number {
  const p = lagosParts(now);
  return Date.UTC(p.year, p.month, p.day, hour, minute) - LAGOS_OFFSET_MS;
}

export function fmtMin(mins: number): string {
  return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
}

export function lagosDayKey(now: number): string {
  const p = lagosParts(now);
  return `${p.year}-${p.month}-${p.day}`;
}

/** Lagos month-day keys with no new entries (mirrors mandate.ts NO_ENTRY_HOLIDAYS). */
const NO_ENTRY_HOLIDAYS = new Set(['12-24', '12-25', '12-31', '01-01']);

/**
 * Weekdays 09:00 <= Lagos time < 21:00, except 24/25/31 Dec and 1 Jan:
 * FX closed (25 Dec, 1 Jan) or thin with wider spreads (24, 31 Dec), and
 * the calendar feed's "holiday" impact never triggers the news blackout.
 * Kept in step with mandate.ts so backtest and live scan agree.
 */
export function isTradingWindowLocal(now: number): boolean {
  const p = lagosParts(now);
  if (p.weekday === 0 || p.weekday === 6) return false;
  const key = `${String(p.month + 1).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
  if (NO_ENTRY_HOLIDAYS.has(key)) return false;
  const mins = p.hour * 60 + p.minute;
  return mins >= 9 * 60 && mins < 21 * 60;
}

function isHighImpact(e: CalendarEventLike): boolean {
  if (e.impact == null) return true;
  const v = String(e.impact).toLowerCase();
  return v === 'high' || v === '3';
}

const eventTime = (e: CalendarEventLike): number => e.time ?? e.timeMs ?? Number.NaN;

export function symbolCurrencies(symbol: string): string[] {
  const s = symbol.toUpperCase().replace(/[^A-Z]/g, '');
  return s.length >= 6 ? [s.slice(0, 3), s.slice(3, 6)] : [s];
}

export function blackoutForLocal(symbol: string, events: CalendarEventLike[], now: number, windowMinutes = 30): CalendarEventLike | null {
  const ccys = symbolCurrencies(symbol);
  const span = windowMinutes * 60_000;
  for (const e of events) {
    if (!isHighImpact(e)) continue;
    if (!(Math.abs(eventTime(e) - now) <= span)) continue;
    const ec = [...(e.currencies ?? []), ...(e.currency ? [e.currency] : [])].map((c) => c.toUpperCase());
    if (ec.length === 0 || ec.some((c) => ccys.includes(c))) return e;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Indicators (pure; Wilder smoothing where standard)
// ---------------------------------------------------------------------------

export function sma(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

/** Population standard deviation (Bollinger Band convention). */
export function stdev(values: number[]): number {
  const m = sma(values);
  return Math.sqrt(values.reduce((s, v) => s + (v - m) ** 2, 0) / values.length);
}

export function bollinger(closes: number[], period = 20, mult = 2): { mid: number; upper: number; lower: number } | null {
  if (closes.length < period) return null;
  const window = closes.slice(-period);
  const mid = sma(window);
  const sd = stdev(window);
  return { mid, upper: mid + mult * sd, lower: mid - mult * sd };
}

/** Wilder RSI series aligned to closes (null until enough data). */
export function rsiSeries(closes: number[], period = 14): Array<number | null> {
  const out: Array<number | null> = closes.map(() => null);
  if (closes.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = (closes[i] as number) - (closes[i - 1] as number);
    if (d > 0) gain += d; else loss -= d;
  }
  gain /= period;
  loss /= period;
  const rsi = () => (loss === 0 ? 100 : 100 - 100 / (1 + gain / loss));
  out[period] = rsi();
  for (let i = period + 1; i < closes.length; i++) {
    const d = (closes[i] as number) - (closes[i - 1] as number);
    gain = (gain * (period - 1) + Math.max(d, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-d, 0)) / period;
    out[i] = rsi();
  }
  return out;
}

/** Wilder ATR (last value), in price units. */
export function atrLast(bars: Bar[], period = 14): number | null {
  if (bars.length <= period) return null;
  const tr = (i: number) => {
    const b = bars[i] as Bar;
    const prevClose = (bars[i - 1] as Bar).close;
    return Math.max(b.high - b.low, Math.abs(b.high - prevClose), Math.abs(b.low - prevClose));
  };
  let atr = 0;
  for (let i = 1; i <= period; i++) atr += tr(i);
  atr /= period;
  for (let i = period + 1; i < bars.length; i++) atr = (atr * (period - 1) + tr(i)) / period;
  return atr;
}

/** Wilder ADX (last value). Needs roughly 2*period bars to warm up. */
export function adxLast(bars: Bar[], period = 14): number | null {
  if (bars.length < period * 2 + 1) return null;
  let trSum = 0;
  let plusDm = 0;
  let minusDm = 0;
  const dxSeries: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i] as Bar;
    const prev = bars[i - 1] as Bar;
    const up = b.high - prev.high;
    const down = prev.low - b.low;
    const pDm = up > down && up > 0 ? up : 0;
    const mDm = down > up && down > 0 ? down : 0;
    const tr = Math.max(b.high - b.low, Math.abs(b.high - prev.close), Math.abs(b.low - prev.close));
    if (i <= period) {
      trSum += tr; plusDm += pDm; minusDm += mDm;
      if (i < period) continue;
    } else {
      trSum = trSum - trSum / period + tr;
      plusDm = plusDm - plusDm / period + pDm;
      minusDm = minusDm - minusDm / period + mDm;
    }
    if (trSum === 0) { dxSeries.push(0); continue; }
    const plusDi = (100 * plusDm) / trSum;
    const minusDi = (100 * minusDm) / trSum;
    const denom = plusDi + minusDi;
    dxSeries.push(denom === 0 ? 0 : (100 * Math.abs(plusDi - minusDi)) / denom);
  }
  if (dxSeries.length < period) return null;
  let adx = sma(dxSeries.slice(0, period));
  for (let i = period; i < dxSeries.length; i++) adx = (adx * (period - 1) + (dxSeries[i] as number)) / period;
  return adx;
}

/** Last EMA value (standard k = 2/(period+1), seeded with the SMA of the first `period` closes). Null until `period` closes exist. */
export function emaLast(closes: number[], period: number): number | null {
  if (closes.length < period || period < 1) return null;
  let ema = sma(closes.slice(0, period));
  const k = 2 / (period + 1);
  for (let i = period; i < closes.length; i++) ema = (closes[i] as number) * k + ema * (1 - k);
  return ema;
}

// ---------------------------------------------------------------------------
// Shared
// ---------------------------------------------------------------------------

function wait(diag: StrategyDiagnostics | undefined, gate: keyof StrategyDiagnostics, reason: string): StrategyEvaluation {
  if (diag) diag[gate]++;
  return { signal: null, reasons: [reason] };
}

function riskGate(diag: StrategyDiagnostics | undefined, riskPips: number): StrategyEvaluation | null {
  if (!(riskPips >= MIN_RISK_PIPS - 1e-9)) return wait(diag, 'riskBlocked', `risk ${riskPips.toFixed(1)}p below minimum ${MIN_RISK_PIPS}p`);
  if (riskPips > MAX_RISK_PIPS + 1e-9) return wait(diag, 'riskBlocked', `risk ${riskPips.toFixed(1)}p above maximum ${MAX_RISK_PIPS}p`);
  return null;
}

function commonGate(symbol: string, now: number, opts: StrategyOptions, diag: StrategyDiagnostics | undefined): StrategyEvaluation | null {
  if (!isTradingWindowLocal(now)) return wait(diag, 'outsideWindow', 'outside trading window (weekdays 09:00-21:00 Africa/Lagos, no entries 24/25/31 Dec or 1 Jan)');
  if (opts.enforceBlackout && blackoutForLocal(symbol, opts.events ?? [], now)) {
    return wait(diag, 'outsideWindow', 'high-impact news blackout');
  }
  return null;
}

/**
 * Intelligence gate (only when opts.intelligence?.enabled): HTF direction
 * must align and the setup-quality score must reach minQualityScore.
 * Returns a WAIT evaluation when the signal is blocked, else null (the
 * caller attaches the returned quality score to the fired evaluation).
 * HARD RULE (Isaac, 2026-12-19): never counter-trend — a long needs
 * D1/H4/H1 up or at minimum not down, a short needs them down or at
 * minimum not up. ANY scored timeframe against the trade blocks it;
 * flat timeframes are neutral. H1 against alone therefore blocks too.
 */
/**
 * Support/resistance placement for a candidate entry (intelligence
 * upgrade only, and only when supportResistance is on). Moves the stop
 * beyond the invalidating level and the target before the opposing
 * level; returns a WAIT evaluation when the setup fails a level check.
 * The caller re-runs the risk gate on the adjusted risk, because moving
 * the stop changes it. When the upgrade or S/R is off, the plain
 * fixed-SL/TP numbers pass through untouched.
 */
function srAdjust(
  side: Side, entry: number, stopLoss: number, riskPips: number, rrTarget: number,
  bars: StrategyBars, pipSize: number, opts: StrategyOptions, diag: StrategyDiagnostics | undefined,
): { blocked: StrategyEvaluation | null; stopLoss: number; riskPips: number; takeProfit: number; entryLevel: SrLevel | null; srOn: boolean } {
  const plain = (r: number) => (side === 'BUY' ? entry + rrTarget * r * pipSize : entry - rrTarget * r * pipSize);
  const intel = opts.intelligence;
  if (!intel?.enabled || !intel.supportResistance) {
    return { blocked: null, stopLoss, riskPips, takeProfit: plain(riskPips), entryLevel: null, srOn: false };
  }
  const sr = applySupportResistance({ side, entry, stopLoss, riskPips, rrTarget, bars, pipSize, options: intel });
  if (sr.blocked) {
    return { blocked: wait(diag, 'levelBlocked', `intelligence: ${sr.blocked}`), stopLoss, riskPips, takeProfit: sr.takeProfit, entryLevel: null, srOn: true };
  }
  return { blocked: null, stopLoss: sr.stopLoss, riskPips: sr.riskPips, takeProfit: sr.takeProfit, entryLevel: sr.entryLevel, srOn: true };
}

function intelligenceGate(
  signal: StrategySignal, bars: StrategyBars, pipSize: number, now: number,
  opts: StrategyOptions, diag: StrategyDiagnostics | undefined,
  srEntryLevel?: SrLevel | null,
): { blocked: StrategyEvaluation | null; quality: SetupQuality | null } {
  const intel = opts.intelligence;
  if (!intel?.enabled) return { blocked: null, quality: null };
  const quality = scoreSetup({
    side: signal.side, riskPips: signal.riskPips, bars, pipSize, now, options: intel,
    ...(srEntryLevel !== undefined ? { sr: { entryLevel: srEntryLevel } } : {}),
  });
  const d = quality.direction;
  // HARD RULE (Isaac, 2026-12-19): buy only in an uptrend, sell only in a
  // downtrend — never counter-trend. A long is allowed only when D1/H4/H1
  // are aligned up, or at minimum not down; a short only when aligned
  // down, or at minimum not up. ANY scored timeframe against the trade
  // rejects the setup — flat timeframes are neutral, not disagreement.
  const against = d.scored.filter((tf) => d[tf.toLowerCase() as 'd1' | 'h4' | 'h1'] === 'against');
  if (against.length > 0) {
    return {
      blocked: wait(diag, 'directionBlocked', `intelligence: counter-trend — ${against.join(' + ')} against the trade (D1 ${d.d1} / H4 ${d.h4} / H1 ${d.h1}); buy only in an uptrend, sell only in a downtrend`),
      quality,
    };
  }
  if (!quality.passes) {
    return {
      blocked: wait(diag, 'qualityBlocked', `intelligence: quality ${quality.qualityScore}/${quality.maxQuality} below ${intel.minQualityScore} (${quality.components.map((c) => `${c.label}: ${c.points}/${c.max}`).join('; ')})`),
      quality,
    };
  }
  return { blocked: null, quality };
}

// ---------------------------------------------------------------------------
// 1. London session range breakout with retest
// ---------------------------------------------------------------------------

export function evaluateLondonBreakout(
  symbol: string, bars: StrategyBars, pipSize: number, now: number, opts: StrategyOptions = {},
): StrategyEvaluation {
  const diag = opts.diagnostics;
  const gate = commonGate(symbol, now, opts, diag);
  if (gate) return gate;
  const sp = paramsOf(opts);
  const p = lagosParts(now);
  const mins = p.hour * 60 + p.minute;
  if (mins <= sp.rangeEndMin || mins > sp.entryCutoffMin) {
    return wait(diag, 'outsideWindow', `London breakout entries only ${fmtMin(sp.rangeEndMin)}-${fmtMin(sp.entryCutoffMin)} Lagos (now ${p.hour}:${String(p.minute).padStart(2, '0')})`);
  }
  const rangeStart = lagosTimeOnDayOf(now, Math.floor(sp.rangeStartMin / 60), sp.rangeStartMin % 60);
  const rangeEnd = lagosTimeOnDayOf(now, Math.floor(sp.rangeEndMin / 60), sp.rangeEndMin % 60);
  const rangeBars = bars.m15.filter((b) => b.time >= rangeStart && b.time < rangeEnd);
  if (rangeBars.length < 6) return wait(diag, 'rangeMissing', `only ${rangeBars.length} M15 bars in the ${fmtMin(sp.rangeStartMin)}-${fmtMin(sp.rangeEndMin)} Lagos range`);
  const rangeHigh = Math.max(...rangeBars.map((b) => b.high));
  const rangeLow = Math.min(...rangeBars.map((b) => b.low));
  const widthPips = (rangeHigh - rangeLow) / pipSize;
  const h1BeforeRangeEnd = bars.h1.filter((b) => b.time + 3_600_000 <= rangeEnd);
  const atr = atrLast(h1BeforeRangeEnd, 14);
  const atrPips = atr === null ? null : atr / pipSize;
  const minWidth = Math.max(sp.minRangePips, atrPips === null ? sp.minRangePips : sp.rangeMinAtrMult * atrPips);
  const maxWidth = Math.min(sp.maxRangePips, atrPips === null ? sp.maxRangePips : sp.rangeMaxAtrMult * atrPips);
  if (widthPips < minWidth) return wait(diag, 'rangeTooNarrow', `range ${widthPips.toFixed(1)}p too narrow (min ${minWidth.toFixed(1)}p vs H1 ATR ${atrPips?.toFixed(1) ?? 'n/a'}p)`);
  if (widthPips > maxWidth) return wait(diag, 'rangeTooWide', `range ${widthPips.toFixed(1)}p too wide (max ${maxWidth.toFixed(1)}p vs H1 ATR ${atrPips?.toFixed(1) ?? 'n/a'}p) — no chase`);

  const after = bars.m15.filter((b) => b.time >= rangeEnd && b.time + 900_000 <= now);
  if (after.length === 0) return wait(diag, 'noBreakout', 'no closed M15 bars after the range yet');
  const buffer = sp.breakoutBufferPips * pipSize;
  let breakoutIdx = -1;
  let side: Side | null = null;
  for (let i = 0; i < after.length; i++) {
    const b = after[i] as Bar;
    if (b.close > rangeHigh + buffer) { breakoutIdx = i; side = 'BUY'; break; }
    if (b.close < rangeLow - buffer) { breakoutIdx = i; side = 'SELL'; break; }
  }
  if (side === null || breakoutIdx < 0) return wait(diag, 'noBreakout', `no M15 close beyond the ${widthPips.toFixed(1)}p range yet`);

  const long = side === 'BUY';
  const edge = long ? rangeHigh : rangeLow;
  const last = after[after.length - 1] as Bar;
  const lastIdx = after.length - 1;
  // Invalidation / chase on bars after the breakout, before any retest entry.
  for (let i = breakoutIdx + 1; i < after.length; i++) {
    const b = after[i] as Bar;
    if (long ? b.close < edge - sp.invalidationPips * pipSize : b.close > edge + sp.invalidationPips * pipSize) {
      return wait(diag, 'invalidated', 'price closed back inside the range after breakout (invalidated for today)');
    }
    if (long ? b.high > edge + widthPips * pipSize : b.low < edge - widthPips * pipSize) {
      return wait(diag, 'chased', 'price ran a full range width without retesting (no chase)');
    }
  }
  // Retest must be the LAST closed M15 bar: dips to the edge, closes back outside, directional close.
  const retestBarsSinceBreakout = lastIdx - breakoutIdx;
  const touchesEdge = long ? last.low <= edge + sp.invalidationPips * pipSize : last.high >= edge - sp.invalidationPips * pipSize;
  const closesOutside = long ? last.close > edge : last.close < edge;
  const directional = long ? last.close > last.open : last.close < last.open;
  if (retestBarsSinceBreakout < 1 || retestBarsSinceBreakout > sp.retestWindowBars || !touchesEdge || !closesOutside || !directional) {
    return wait(diag, 'breakoutNoRetest', `breakout ${side} printed, waiting for a retest bar at the range edge (within ${sp.retestWindowBars} M15 bars)`);
  }
  const entry = last.close;
  const chasePips = Math.abs(entry - edge) / pipSize;
  if (chasePips > sp.chaseFrac * widthPips) return wait(diag, 'chased', `retest close ${chasePips.toFixed(1)}p beyond the edge (max ${(sp.chaseFrac * widthPips).toFixed(1)}p)`);
  let stopLoss = long
    ? Math.min(last.low, edge) - 2 * pipSize
    : Math.max(last.high, edge) + 2 * pipSize;
  let riskPips = Math.abs(entry - stopLoss) / pipSize;
  const blocked = riskGate(diag, riskPips);
  if (blocked) return blocked;
  // Intelligence S/R: stop beyond the invalidating level, target before
  // the opposing level (new version only; plain rules pass through).
  const sr = srAdjust(side, entry, stopLoss, riskPips, sp.rrTarget, bars, pipSize, opts, diag);
  if (sr.blocked) return sr.blocked;
  stopLoss = sr.stopLoss;
  riskPips = sr.riskPips;
  const takeProfit = sr.takeProfit;
  const reblocked = riskGate(diag, riskPips);
  if (reblocked) return reblocked;
  const signal: StrategySignal = {
    strategy: 'london_breakout', symbol, side, entryType: 'market',
    entry, stopLoss, takeProfit, rr: sp.rrTarget, riskPips, rewardPips: sp.rrTarget * riskPips,
    reason: `London breakout ${side}: ${fmtMin(sp.rangeStartMin)}-${fmtMin(sp.rangeEndMin)} Lagos range ${widthPips.toFixed(1)}p, breakout close beyond ${edge.toFixed(5)}, retest held, target ${sp.rrTarget}R, flat by 21:00`,
    zone: { low: rangeLow, high: rangeHigh, kind: 'london-range', timeframe: 'M15' },
    createdAt: now,
  };
  const intelGate = intelligenceGate(signal, bars, pipSize, now, opts, diag, sr.srOn ? sr.entryLevel : undefined);
  if (intelGate.blocked) return intelGate.blocked;
  if (diag) diag.fired++;
  return {
    signal,
    reasons: ['London breakout conditions met'],
    ...(intelGate.quality ? { intelligence: intelGate.quality } : {}),
  };
}

// ---------------------------------------------------------------------------
// 2. Range mean reversion (Bollinger + RSI, ADX range filter)
// ---------------------------------------------------------------------------

export function evaluateRangeMeanReversion(
  symbol: string, bars: StrategyBars, pipSize: number, now: number, opts: StrategyOptions = {},
): StrategyEvaluation {
  const diag = opts.diagnostics;
  const gate = commonGate(symbol, now, opts, diag);
  if (gate) return gate;
  const sp = paramsOf(opts);
  const p = lagosParts(now);
  const mins = p.hour * 60 + p.minute;
  if (mins > MEANREV_ENTRY_CUTOFF_LAGOS) {
    return wait(diag, 'outsideWindow', 'mean-reversion entries stop at 19:30 Lagos (flat by 21:00)');
  }
  if (p.minute !== 0) return wait(diag, 'outsideWindow', 'mean reversion evaluates on H1 closes only');
  const h1 = bars.h1;
  if (h1.length < 60) return wait(diag, 'noExtreme', `only ${h1.length} H1 bars (need 60 for BB/RSI/ADX warm-up)`);
  const adx = adxLast(h1, sp.adxPeriod);
  if (adx === null || adx >= sp.adxMax) {
    return wait(diag, 'trendBlocked', `ADX ${adx?.toFixed(1) ?? 'n/a'} >= ${sp.adxMax} — trending, mean reversion off`);
  }
  const closes = h1.map((b) => b.close);
  const prevBb = bollinger(closes.slice(0, -1), sp.bbPeriod, sp.bbMult);
  const lastBb = bollinger(closes, sp.bbPeriod, sp.bbMult);
  const rsi = rsiSeries(closes, sp.rsiPeriod);
  const prevRsi = rsi[rsi.length - 2] ?? null;
  const lastRsi = rsi[rsi.length - 1] ?? null;
  if (!prevBb || !lastBb || prevRsi === null || lastRsi === null) {
    return wait(diag, 'noExtreme', 'indicators not warmed up');
  }
  const prev = h1[h1.length - 2] as Bar;
  const prev2 = h1[h1.length - 3] as Bar;
  const last = h1[h1.length - 1] as Bar;
  const prev2Bb = bollinger(closes.slice(0, -2), sp.bbPeriod, sp.bbMult);
  const prev2Rsi = rsi[rsi.length - 3] ?? null;
  const longSetup =
    (prev.close < prevBb.lower && prevRsi < sp.rsiLow) ||
    (!!prev2Bb && prev2Rsi !== null && prev2.close < prev2Bb.lower && prev2Rsi < sp.rsiLow && prev.close < prevBb.mid);
  const shortSetup =
    (prev.close > prevBb.upper && prevRsi > sp.rsiHigh) ||
    (!!prev2Bb && prev2Rsi !== null && prev2.close > prev2Bb.upper && prev2Rsi > sp.rsiHigh && prev.close > prevBb.mid);
  if (!longSetup && !shortSetup) {
    return wait(diag, 'noExtreme', `no Bollinger/RSI extreme on prior 2 H1 bars (RSI ${prevRsi.toFixed(1)}, ADX ${adx.toFixed(1)})`);
  }
  const long = longSetup;
  const reentered = long
    ? last.close > lastBb.lower && lastRsi > prevRsi
    : last.close < lastBb.upper && lastRsi < prevRsi;
  if (!reentered) {
    return wait(diag, 'noReentry', `extreme printed but no close back inside the band with RSI turning (RSI ${prevRsi.toFixed(1)} -> ${lastRsi.toFixed(1)})`);
  }
  const entry = last.close;
  let stopLoss = long
    ? Math.min(prev2.low, prev.low, last.low) - 2 * pipSize
    : Math.max(prev2.high, prev.high, last.high) + 2 * pipSize;
  let riskPips = Math.abs(entry - stopLoss) / pipSize;
  const blocked = riskGate(diag, riskPips);
  if (blocked) return blocked;
  // Intelligence S/R: entry must sit at/near a swing level (the band edge
  // alone is not enough), stop beyond the invalidating level, target
  // before the opposing level (new version only; plain rules pass through).
  const sr = srAdjust(long ? 'BUY' : 'SELL', entry, stopLoss, riskPips, sp.rrTarget, bars, pipSize, opts, diag);
  if (sr.blocked) return sr.blocked;
  stopLoss = sr.stopLoss;
  riskPips = sr.riskPips;
  const takeProfit = sr.takeProfit;
  const reblocked = riskGate(diag, riskPips);
  if (reblocked) return reblocked;
  const rewardPips = sp.rrTarget * riskPips;
  const rr = sp.rrTarget;
  const oppositeBand = long ? lastBb.upper : lastBb.lower;
  if (long ? takeProfit > oppositeBand : takeProfit < oppositeBand) {
    return wait(diag, 'rrBlocked', `2R target ${takeProfit.toFixed(5)} beyond opposite Bollinger band ${oppositeBand.toFixed(5)} — skipped, not mean reversion`);
  }
  if (long ? entry >= lastBb.mid : entry <= lastBb.mid) {
    return wait(diag, 'rrBlocked', 'entry already past the middle band — reversion mostly done, skipped');
  }
  const signal: StrategySignal = {
    strategy: 'range_mean_reversion', symbol, side: long ? 'BUY' : 'SELL', entryType: 'market',
    entry, stopLoss, takeProfit, rr, riskPips, rewardPips,
    reason: `Range mean reversion ${long ? 'BUY' : 'SELL'}: ADX ${adx.toFixed(1)} < ${sp.adxMax}, H1 close outside Bollinger(${sp.bbPeriod},${sp.bbMult}) with RSI ${prevRsi.toFixed(1)}, re-entry close inside band, target ${sp.rrTarget}R ${takeProfit.toFixed(5)} through middle band ${lastBb.mid.toFixed(5)}, flat by 21:00`,
    zone: { low: lastBb.lower, high: lastBb.upper, kind: 'bollinger-band', timeframe: 'H1' },
    createdAt: now,
  };
  const intelGate = intelligenceGate(signal, bars, pipSize, now, opts, diag, sr.srOn ? sr.entryLevel : undefined);
  if (intelGate.blocked) return intelGate.blocked;
  if (diag) diag.fired++;
  return {
    signal,
    reasons: ['Range mean reversion conditions met'],
    ...(intelGate.quality ? { intelligence: intelGate.quality } : {}),
  };
}

// ---------------------------------------------------------------------------
// 3. Trend pullback continuation (EMA trend on D1+H4, pullback to the H1
//    EMA, M15 confirmation close back in trend direction)
// ---------------------------------------------------------------------------

export function evaluateTrendPullback(
  symbol: string, bars: StrategyBars, pipSize: number, now: number, opts: StrategyOptions = {},
): StrategyEvaluation {
  const diag = opts.diagnostics;
  const gate = commonGate(symbol, now, opts, diag);
  if (gate) return gate;
  const sp = paramsOf(opts);
  const p = lagosParts(now);
  const mins = p.hour * 60 + p.minute;
  if (mins > TRENDPULLBACK_ENTRY_CUTOFF_LAGOS) {
    return wait(diag, 'outsideWindow', 'trend-pullback entries stop at 19:30 Lagos (flat by 21:00)');
  }
  const h1 = bars.h1;
  const h4 = bars.h4 ?? [];
  const d1 = bars.d1 ?? [];
  if (h1.length < 60 || h4.length < 60 || d1.length < 30) {
    return wait(diag, 'noExtreme', `not warmed up: H1 ${h1.length}/60, H4 ${h4.length}/60, D1 ${d1.length}/30 bars`);
  }
  // Trend: fast EMA above slow EMA on BOTH H4 and D1 for long, below on
  // BOTH for short. One timeframe disagreeing = no trade.
  const h4Fast = emaLast(h4.map((b) => b.close), sp.trendEmaFast);
  const h4Slow = emaLast(h4.map((b) => b.close), sp.trendEmaSlow);
  const d1Fast = emaLast(d1.map((b) => b.close), sp.trendEmaFast);
  const d1Slow = emaLast(d1.map((b) => b.close), sp.trendEmaSlow);
  if (h4Fast === null || h4Slow === null || d1Fast === null || d1Slow === null) {
    return wait(diag, 'trendBlocked', 'trend EMAs not warmed up on H4/D1');
  }
  const up = h4Fast > h4Slow && d1Fast > d1Slow;
  const down = h4Fast < h4Slow && d1Fast < d1Slow;
  if (!up && !down) {
    return wait(diag, 'trendBlocked', `H4/D1 EMA trend not aligned (H4 EMA${sp.trendEmaFast} ${h4Fast.toFixed(5)} vs EMA${sp.trendEmaSlow} ${h4Slow.toFixed(5)}, D1 EMA${sp.trendEmaFast} ${d1Fast.toFixed(5)} vs EMA${sp.trendEmaSlow} ${d1Slow.toFixed(5)})`);
  }
  const long = up;
  // Pullback: on closed H1 bars, the lowest low (long) / highest high
  // (short) of the last pullbackLookbackBars bars must come within
  // pullbackMaxDistPips of the H1 EMA, and the last H1 close must be
  // back on the trend side of the EMA.
  const h1Closes = h1.map((b) => b.close);
  const h1Ema = emaLast(h1Closes, sp.pullbackEmaPeriod);
  if (h1Ema === null) return wait(diag, 'noPullback', 'H1 EMA not warmed up');
  const windowBars = h1.slice(-sp.pullbackLookbackBars);
  const pullbackLow = Math.min(...windowBars.map((b) => b.low));
  const pullbackHigh = Math.max(...windowBars.map((b) => b.high));
  const distPips = sp.pullbackMaxDistPips * pipSize;
  const lastH1 = h1[h1.length - 1] as Bar;
  const touched = long
    ? pullbackLow <= h1Ema + distPips
    : pullbackHigh >= h1Ema - distPips;
  const backAbove = long ? lastH1.close > h1Ema : lastH1.close < h1Ema;
  if (!touched || !backAbove) {
    return wait(diag, 'noPullback', `no pullback to the H1 EMA(${sp.pullbackEmaPeriod}) zone in the last ${sp.pullbackLookbackBars} H1 bars (EMA ${h1Ema.toFixed(5)}, pullback ${long ? 'low' : 'high'} ${(long ? pullbackLow : pullbackHigh).toFixed(5)}, last H1 close ${lastH1.close.toFixed(5)})`);
  }
  // Confirmation: last closed M15 bar closes back in trend direction,
  // beyond the pullback extreme.
  const m15 = bars.m15;
  if (m15.length === 0) return wait(diag, 'noConfirmation', 'no closed M15 bars yet');
  const lastM15 = m15[m15.length - 1] as Bar;
  const confirmed = long
    ? lastM15.close > lastM15.open && lastM15.close > pullbackLow
    : lastM15.close < lastM15.open && lastM15.close < pullbackHigh;
  if (!confirmed) {
    return wait(diag, 'noConfirmation', `pullback printed but no M15 confirmation close back in trend direction (M15 ${lastM15.open.toFixed(5)} -> ${lastM15.close.toFixed(5)})`);
  }
  const entry = lastM15.close;
  let stopLoss = long
    ? pullbackLow - sp.stopBufferPips * pipSize
    : pullbackHigh + sp.stopBufferPips * pipSize;
  let riskPips = Math.abs(entry - stopLoss) / pipSize;
  const blocked = riskGate(diag, riskPips);
  if (blocked) return blocked;
  // Intelligence S/R: stop beyond the invalidating level, target before
  // the opposing level (new version only; plain rules pass through).
  const sr = srAdjust(long ? 'BUY' : 'SELL', entry, stopLoss, riskPips, sp.rrTarget, bars, pipSize, opts, diag);
  if (sr.blocked) return sr.blocked;
  stopLoss = sr.stopLoss;
  riskPips = sr.riskPips;
  const takeProfit = sr.takeProfit;
  const reblocked = riskGate(diag, riskPips);
  if (reblocked) return reblocked;
  const signal: StrategySignal = {
    strategy: 'trend_pullback', symbol, side: long ? 'BUY' : 'SELL', entryType: 'market',
    entry, stopLoss, takeProfit, rr: sp.rrTarget, riskPips, rewardPips: sp.rrTarget * riskPips,
    reason: `Trend pullback ${long ? 'BUY' : 'SELL'}: H4+D1 EMA(${sp.trendEmaFast}/${sp.trendEmaSlow}) aligned ${long ? 'up' : 'down'}, H1 pullback to EMA(${sp.pullbackEmaPeriod}) ${h1Ema.toFixed(5)} (extreme ${(long ? pullbackLow : pullbackHigh).toFixed(5)}), M15 confirmation close ${lastM15.close.toFixed(5)}, target ${sp.rrTarget}R, flat by 21:00`,
    zone: { low: Math.min(pullbackLow, h1Ema), high: Math.max(pullbackHigh, h1Ema), kind: 'pullback-zone', timeframe: 'H1' },
    createdAt: now,
  };
  const intelGate = intelligenceGate(signal, bars, pipSize, now, opts, diag, sr.srOn ? sr.entryLevel : undefined);
  if (intelGate.blocked) return intelGate.blocked;
  if (diag) diag.fired++;
  return {
    signal,
    reasons: ['Trend pullback conditions met'],
    ...(intelGate.quality ? { intelligence: intelGate.quality } : {}),
  };
}

export function evaluateStrategy(
  strategy: StrategyId, symbol: string, bars: StrategyBars, pipSize: number, now: number, opts: StrategyOptions = {},
): StrategyEvaluation {
  if (strategy === 'london_breakout') return evaluateLondonBreakout(symbol, bars, pipSize, now, opts);
  if (strategy === 'trend_pullback') return evaluateTrendPullback(symbol, bars, pipSize, now, opts);
  return evaluateRangeMeanReversion(symbol, bars, pipSize, now, opts);
}

export function strategyFromParameters(params: unknown): StrategyId | null {
  if (!params || typeof params !== 'object') return null;
  const p = params as { mode?: unknown; strategy?: unknown };
  if (p.mode !== 'two_strategy') return null;
  return p.strategy === 'london_breakout' || p.strategy === 'range_mean_reversion' || p.strategy === 'trend_pullback' ? p.strategy : null;
}
