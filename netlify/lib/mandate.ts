/**
 * Isaac's trading mandate as pure, testable rules. No broker, no I/O, no env.
 *
 * This module is the hard risk layer. Strategy/fundamental code may decide a
 * setup looks attractive, but nothing may be placed unless validateOrderIntent
 * returns ok. In particular a fundamental bias score can never raise these
 * caps, widen a stop, or override the trading window / news blackout.
 *
 * Rules encoded here:
 *  - 7 major FX pairs only (no gold, crypto, indices, crosses).
 *  - Planned risk <= USD 2 per trade and <= USD 10 across open + pending.
 *    (Amended 2026-12-17 by Isaac, Option 1: keep the USD 10 total cap, drop
 *    per-trade risk from USD 5 to USD 2, prove edge, scale later. Streak math:
 *    4 losses x USD 2 = USD 8 (survives the cap), 5 losses x USD 2 = USD 10
 *    (hits the floor exactly — does NOT survive). A 5- or 6-loss streak still
 *    breaches, so entry quality has to
 *    shorten streaks; risk alone cannot. See streakAwareRiskUsd: after a loss
 *    today the next trade risks USD 1, so a 2-loss day costs at most USD 3
 *    before the daily loss-streak pause stops new entries.)
 *  - USD 10,000 baseline, USD 9,990 equity floor: worst-case equity if every
 *    stop (open and pending, as if filled) is hit must stay >= the floor.
 *  - Daily realised profit >= USD 50 locks out new trades for the day.
 *  - Minimum reward:risk 1:2, SL and TP on the correct sides of entry.
 *  - Max 3 open positions, max 2 pending orders, one exposure per pair, and
 *    never an open position and a pending order on the same pair. Because a
 *    pending order can fill between scans, open + pending together are also
 *    capped at 3 slots, so a fill can never create a fourth position.
 *    (Amended 2026-12-17 by Isaac: was max 2 open / 2 slots combined.)
 *  - New entries only Mon-Fri 09:00-21:00 Africa/Lagos; on Friday no new
 *    entries at/after 20:00 and everything is closed before 21:00 (no
 *    weekend holding, no overnight/weekend pending orders).
 *  - No new entries on 24, 25 or 31 Dec or 1 Jan (Lagos date): FX is closed
 *    on 25 Dec / 1 Jan at brokers that publish holiday hours and thin with
 *    wider spreads on 24 / 31 Dec (Pepperstone warns of exactly that), and
 *    the calendar feed maps "holiday" impact to low, so the news blackout
 *    would never catch these days. Added 2026-12-23, before the AUDUSD demo
 *    strategy's first Christmas week. Housekeeping still closes any open
 *    position by 21:00 Lagos, so this only blocks new entries.
 *  - A pending order's verified expiry must be at least 5 minutes before the
 *    earliest of 21:00 Lagos, the next news-blackout start, and (Friday)
 *    20:00 Lagos. If that expiry is not in the future, do not place it.
 *  - Safety-first guardrails (capital protection first; added 2026-12-17):
 *    spread guard — no trade when the current spread for the pair is wider
 *    than its measured p90 threshold; daily loss-streak pause — no new entry
 *    after 2 consecutive losing trades that day; USD-direction cap — at most
 *    one USD-long and one USD-short exposure at once (every major is a USD
 *    bet, so this also caps the book at 2 concurrent opposite-direction
 *    exposures); intraday drawdown pause — no new entry once equity has
 *    fallen USD 10 or more from the start of the Lagos day (realised +
 *    unrealised). All four are enforced in validateOrderIntent, so the live
 *    scan and any other caller get them from the same place.
 */

export const ALLOWED_SYMBOLS = [
  'EURUSD',
  'GBPUSD',
  'USDJPY',
  'AUDUSD',
  'USDCAD',
  'USDCHF',
  'NZDUSD',
] as const;

export type AllowedSymbol = (typeof ALLOWED_SYMBOLS)[number];

export const MAX_RISK_PER_TRADE_USD = 2;
export const MAX_TOTAL_RISK_USD = 10;
/** Alias: the USD 10 cap covers open positions and pending orders together. */
export const MAX_TOTAL_OPEN_RISK_USD = MAX_TOTAL_RISK_USD;
export const BASELINE_EQUITY_USD = 10_000;
export const EQUITY_FLOOR_USD = 9_990;
export const TOTAL_LOSS_CAP_USD = BASELINE_EQUITY_USD - EQUITY_FLOOR_USD; // USD 10
export const DAILY_PROFIT_LOCK_USD = 50;
export const MIN_RISK_REWARD = 2;
export const MAX_OPEN_POSITIONS = 3;
export const MAX_PENDING_ORDERS = 2;
/** Open + pending slots combined; see header note on fills between scans. */
export const MAX_TOTAL_EXPOSURES = 3;
export const MAX_EXPOSURES_PER_SYMBOL = 1;
export const TRADING_TIME_ZONE = 'Africa/Lagos';
export const TRADING_START_HOUR_LAGOS = 9;
export const TRADING_END_HOUR_LAGOS = 21;
export const FRIDAY_NEW_ENTRY_CUTOFF_HOUR_LAGOS = 20;
export const FRIDAY_CLOSE_BY_HOUR_LAGOS = 21;
export const PENDING_EXPIRY_BUFFER_MINUTES = 5;
export const NEWS_BLACKOUT_MINUTES = 30;
/** Outer bound from the mandate; the USD 2 cap is far stricter at this equity. */
export const MAX_RISK_PCT_OF_EQUITY = 0.5;
/** Guardrail: no new entry after this many consecutive losing trades in one Lagos day. */
export const MAX_CONSECUTIVE_LOSSES_PER_DAY = 2;
/**
 * Guardrail: pause new entries once equity (realised + unrealised) has fallen
 * this far below the equity at the start of the Lagos day. Equals the USD 10
 * total loss cap, but measured from the day's open — so it also stops the
 * bleeding on a day that started with banked profit above the baseline,
 * where the 9,990 floor alone would not trigger yet.
 */
export const MAX_INTRADAY_DRAWDOWN_USD = 10;
/** Guardrail: at most one USD-long and one USD-short exposure at once. */
export const MAX_USD_LONG_EXPOSURES = 1;
export const MAX_USD_SHORT_EXPOSURES = 1;

export const MANDATE = {
  allowedSymbols: ALLOWED_SYMBOLS,
  maxRiskPerTradeUsd: MAX_RISK_PER_TRADE_USD,
  maxTotalRiskUsd: MAX_TOTAL_RISK_USD,
  baselineEquityUsd: BASELINE_EQUITY_USD,
  equityFloorUsd: EQUITY_FLOOR_USD,
  totalLossCapUsd: TOTAL_LOSS_CAP_USD,
  dailyProfitLockUsd: DAILY_PROFIT_LOCK_USD,
  minRiskReward: MIN_RISK_REWARD,
  maxOpenPositions: MAX_OPEN_POSITIONS,
  maxPendingOrders: MAX_PENDING_ORDERS,
  maxTotalExposures: MAX_TOTAL_EXPOSURES,
  timeZone: TRADING_TIME_ZONE,
  tradingStartHourLagos: TRADING_START_HOUR_LAGOS,
  tradingEndHourLagos: TRADING_END_HOUR_LAGOS,
  fridayNewEntryCutoffHourLagos: FRIDAY_NEW_ENTRY_CUTOFF_HOUR_LAGOS,
  pendingExpiryBufferMinutes: PENDING_EXPIRY_BUFFER_MINUTES,
  newsBlackoutMinutes: NEWS_BLACKOUT_MINUTES,
  maxConsecutiveLossesPerDay: MAX_CONSECUTIVE_LOSSES_PER_DAY,
  maxIntradayDrawdownUsd: MAX_INTRADAY_DRAWDOWN_USD,
  maxUsdLongExposures: MAX_USD_LONG_EXPOSURES,
  maxUsdShortExposures: MAX_USD_SHORT_EXPOSURES,
} as const;

const EPS = 1e-9;
const MINUTE_MS = 60_000;

export type TradeSide = 'buy' | 'sell';
export type TradeSideInput = TradeSide | 'long' | 'short' | 'BUY' | 'SELL';
export type TimeInput = Date | number;

export function normalizeSymbol(symbol: string): string {
  return String(symbol ?? '').toUpperCase().replace(/[^A-Z]/g, '');
}

export function isAllowedSymbol(symbol: string): symbol is AllowedSymbol {
  return (ALLOWED_SYMBOLS as readonly string[]).includes(normalizeSymbol(symbol));
}

export function normalizeSide(side: TradeSideInput | string): TradeSide | null {
  const s = String(side ?? '').trim().toLowerCase();
  if (s === 'buy' || s === 'long') return 'buy';
  if (s === 'sell' || s === 'short') return 'sell';
  return null;
}

function toMs(t: TimeInput): number {
  return t instanceof Date ? t.getTime() : Number(t);
}

// ---------------------------------------------------------------------------
// Africa/Lagos wall clock
// ---------------------------------------------------------------------------

export interface LagosParts {
  epochMs: number;
  year: number;
  /** 1-12 */
  month: number;
  day: number;
  /** 0 = Sunday ... 6 = Saturday, in Lagos. */
  weekday: number;
  weekdayName: string;
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
  minutesOfDay: number;
  /** Lagos calendar date, YYYY-MM-DD. */
  dateKey: string;
}

const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const lagosFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: TRADING_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

export function lagosParts(now: TimeInput): LagosParts {
  const epochMs = toMs(now);
  const fields: Record<string, string> = {};
  for (const part of lagosFormat.formatToParts(new Date(epochMs))) {
    fields[part.type] = part.value;
  }
  const year = Number(fields.year);
  const month = Number(fields.month);
  const day = Number(fields.day);
  const hour = Number(fields.hour) % 24;
  const minute = Number(fields.minute);
  const second = Number(fields.second);
  const weekday = WEEKDAY_NAMES.indexOf(fields.weekday ?? '');
  return {
    epochMs,
    year,
    month,
    day,
    weekday,
    weekdayName: fields.weekday ?? '',
    hour,
    minute,
    second,
    millisecond: ((epochMs % 1000) + 1000) % 1000,
    minutesOfDay: hour * 60 + minute,
    dateKey: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
  };
}

/** Offset of Lagos wall time ahead of UTC at an instant, in ms. */
function lagosOffsetMs(epochMs: number): number {
  const p = lagosParts(epochMs);
  const wallAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return wallAsUtc - Math.floor(epochMs / 1000) * 1000;
}

/** Epoch ms for a Lagos wall-clock time (month is 1-12). */
export function lagosWallClockToMs(wall: {
  year: number;
  month: number;
  day: number;
  hour?: number;
  minute?: number;
  second?: number;
}): number {
  const wallAsUtc = Date.UTC(
    wall.year,
    wall.month - 1,
    wall.day,
    wall.hour ?? 0,
    wall.minute ?? 0,
    wall.second ?? 0,
  );
  // Two passes so the offset is evaluated at (approximately) the right instant.
  let epoch = wallAsUtc - lagosOffsetMs(wallAsUtc);
  epoch = wallAsUtc - lagosOffsetMs(epoch);
  return epoch;
}

function lagosDayAtHourMs(parts: LagosParts, hour: number, minute = 0): number {
  return lagosWallClockToMs({ year: parts.year, month: parts.month, day: parts.day, hour, minute });
}

/** Lagos month-day keys with no new entries: Christmas Eve/Day, New Year's Eve/Day. */
export const NO_ENTRY_HOLIDAYS: ReadonlySet<string> = new Set(['12-24', '12-25', '12-31', '01-01']);

export function holidayName(month: number, day: number): string | null {
  const key = `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  if (!NO_ENTRY_HOLIDAYS.has(key)) return null;
  return key === '12-24' ? 'Christmas Eve'
    : key === '12-25' ? 'Christmas Day'
    : key === '12-31' ? "New Year's Eve"
    : "New Year's Day";
}

function nextTradingOpenMs(nowMs: number, parts: LagosParts): number {
  for (let addDays = 0; addDays < 10; addDays++) {
    const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + addDays));
    const weekday = date.getUTCDay(); // weekday of that Lagos calendar date
    if (weekday === 0 || weekday === 6) continue;
    if (holidayName(date.getUTCMonth() + 1, date.getUTCDate())) continue;
    const open = lagosWallClockToMs({
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      hour: TRADING_START_HOUR_LAGOS,
    });
    if (open > nowMs) return open;
  }
  return nowMs; // unreachable in practice
}

// ---------------------------------------------------------------------------
// Trading window
// ---------------------------------------------------------------------------

export interface TradingWindow {
  /** True when a NEW entry (market or pending) may be placed now. */
  allowed: boolean;
  reason: string;
  lagos: LagosParts;
  /** Epoch ms by which positions must be closed today (21:00 Lagos), on weekdays before then. */
  closeBy?: number;
  /** Epoch ms after which no new entries today (21:00, or 20:00 on Friday). */
  newEntriesUntilMs?: number;
  /** Epoch ms of the next 09:00 Lagos weekday open, when currently closed. */
  nextOpenMs?: number;
}

export function isTradingWindow(now: TimeInput): TradingWindow {
  const nowMs = toMs(now);
  const lagos = lagosParts(nowMs);
  const isWeekday = lagos.weekday >= 1 && lagos.weekday <= 5;
  const isFriday = lagos.weekday === 5;
  const closeBy = isWeekday ? lagosDayAtHourMs(lagos, TRADING_END_HOUR_LAGOS) : undefined;
  const newEntriesUntilMs = isWeekday
    ? lagosDayAtHourMs(lagos, isFriday ? FRIDAY_NEW_ENTRY_CUTOFF_HOUR_LAGOS : TRADING_END_HOUR_LAGOS)
    : undefined;

  if (!Number.isFinite(nowMs)) {
    return { allowed: false, reason: 'invalid time; cannot verify the Lagos trading window', lagos };
  }
  const holiday = holidayName(lagos.month, lagos.day);
  if (holiday) {
    return {
      allowed: false,
      reason: `${holiday} (${lagos.dateKey}) in Africa/Lagos; FX closed or thin with wider spreads, no new entries`,
      lagos,
      closeBy,
      newEntriesUntilMs,
      nextOpenMs: nextTradingOpenMs(nowMs, lagos),
    };
  }
  if (!isWeekday) {
    return {
      allowed: false,
      reason: `weekend in Africa/Lagos (${lagos.weekdayName}); no new entries and no weekend holding`,
      lagos,
      nextOpenMs: nextTradingOpenMs(nowMs, lagos),
    };
  }
  if (lagos.minutesOfDay < TRADING_START_HOUR_LAGOS * 60) {
    return {
      allowed: false,
      reason: `before 09:00 Africa/Lagos; new entries open at 09:00 Lagos`,
      lagos,
      closeBy,
      newEntriesUntilMs,
      nextOpenMs: nextTradingOpenMs(nowMs, lagos),
    };
  }
  if (isFriday && lagos.minutesOfDay >= FRIDAY_NEW_ENTRY_CUTOFF_HOUR_LAGOS * 60) {
    return {
      allowed: false,
      reason: 'Friday at/after 20:00 Africa/Lagos; no new entries, close everything before 21:00 Lagos',
      lagos,
      closeBy: nowMs < (closeBy ?? 0) ? closeBy : undefined,
      newEntriesUntilMs,
      nextOpenMs: nextTradingOpenMs(nowMs, lagos),
    };
  }
  if (lagos.minutesOfDay >= TRADING_END_HOUR_LAGOS * 60) {
    return {
      allowed: false,
      reason: 'at/after 21:00 Africa/Lagos; trading window closed, no overnight holding',
      lagos,
      newEntriesUntilMs,
      nextOpenMs: nextTradingOpenMs(nowMs, lagos),
    };
  }
  return {
    allowed: true,
    reason: isFriday
      ? 'inside Friday window; new entries until 20:00 Lagos, close before 21:00 Lagos'
      : 'inside 09:00-21:00 Africa/Lagos weekday window',
    lagos,
    closeBy,
    newEntriesUntilMs,
  };
}

// ---------------------------------------------------------------------------
// Pending-order expiry
// ---------------------------------------------------------------------------

export interface PendingExpiry {
  /** Epoch ms to set (and verify) as the broker expiry, or null: do not place. */
  expiryMs: number | null;
  /** The boundary the expiry is buffered against, when one applies. */
  boundaryMs: number | null;
  limitingFactor: 'lagos_close' | 'news_blackout' | 'friday_cutoff' | null;
  reason: string;
}

/**
 * Latest compliant pending expiry: 5 minutes before the earliest of 21:00
 * Lagos today, the next blackout start (if given), and Friday 20:00 Lagos.
 * Returns expiryMs null when that moment is not in the future (or it is a
 * weekend) — the order must not be placed. On a weekday before 09:00 the
 * formula still returns today's expiry for planning; placement itself must
 * wait for the window (see isTradingWindow / validateOrderIntent).
 */
export function computePendingExpiryDetails(
  now: TimeInput,
  nextBlackoutStart?: TimeInput | null,
): PendingExpiry {
  const nowMs = toMs(now);
  if (!Number.isFinite(nowMs)) {
    return { expiryMs: null, boundaryMs: null, limitingFactor: null, reason: 'invalid time; do not place a pending order' };
  }
  const lagos = lagosParts(nowMs);
  if (lagos.weekday === 0 || lagos.weekday === 6) {
    return {
      expiryMs: null,
      boundaryMs: null,
      limitingFactor: null,
      reason: 'weekend in Africa/Lagos; pending orders never carry over the weekend',
    };
  }
  const holiday = holidayName(lagos.month, lagos.day);
  if (holiday) {
    return {
      expiryMs: null,
      boundaryMs: null,
      limitingFactor: null,
      reason: `${holiday} (${lagos.dateKey}); no pending orders on a closed/thin holiday market`,
    };
  }

  const candidates: Array<{ boundaryMs: number; factor: NonNullable<PendingExpiry['limitingFactor']> }> = [
    { boundaryMs: lagosDayAtHourMs(lagos, TRADING_END_HOUR_LAGOS), factor: 'lagos_close' },
  ];
  if (lagos.weekday === 5) {
    candidates.push({
      boundaryMs: lagosDayAtHourMs(lagos, FRIDAY_NEW_ENTRY_CUTOFF_HOUR_LAGOS),
      factor: 'friday_cutoff',
    });
  }
  if (nextBlackoutStart !== undefined && nextBlackoutStart !== null) {
    const blackoutMs = toMs(nextBlackoutStart);
    if (!Number.isFinite(blackoutMs)) {
      return {
        expiryMs: null,
        boundaryMs: null,
        limitingFactor: null,
        reason: 'next blackout start is invalid; do not place a pending order without a verified expiry',
      };
    }
    candidates.push({ boundaryMs: blackoutMs, factor: 'news_blackout' });
  }

  candidates.sort((a, b) => a.boundaryMs - b.boundaryMs);
  const earliest = candidates[0] as (typeof candidates)[number];
  const expiryMs = earliest.boundaryMs - PENDING_EXPIRY_BUFFER_MINUTES * MINUTE_MS;
  if (expiryMs <= nowMs) {
    return {
      expiryMs: null,
      boundaryMs: earliest.boundaryMs,
      limitingFactor: earliest.factor,
      reason:
        `compliant expiry (${new Date(expiryMs).toISOString()}, 5 minutes before the ` +
        `${earliest.factor.replace('_', ' ')} boundary) is not in the future; do not place the pending order`,
    };
  }
  return {
    expiryMs,
    boundaryMs: earliest.boundaryMs,
    limitingFactor: earliest.factor,
    reason: `expiry 5 minutes before the ${earliest.factor.replace('_', ' ')} boundary`,
  };
}

/** Epoch ms expiry, or null when no compliant future expiry exists. */
export function computePendingExpiry(now: TimeInput, nextBlackoutStart?: TimeInput | null): number | null {
  return computePendingExpiryDetails(now, nextBlackoutStart).expiryMs;
}

// ---------------------------------------------------------------------------
// Order-intent validation
// ---------------------------------------------------------------------------

export interface Exposure {
  symbol: string;
  /** Planned USD loss if this exposure's stop is hit (pending counts as filled). */
  riskUsd: number;
  /**
   * Side of the exposure, when known (the live scan and the backtester always
   * supply it; the USD-direction guard only counts exposures that carry one).
   */
  side?: TradeSideInput;
}

export interface OrderIntent {
  symbol: string;
  side: TradeSideInput;
  entry: number;
  sl: number;
  tp: number;
  plannedRiskUsd: number;
  openPositions: Exposure[];
  pendingOrders: Exposure[];
  equity: number;
  dailyRealizedPnl: number;
  now: TimeInput;
  /** 'market' (default) or 'pending'. Caps apply to the combined book either way. */
  kind?: 'market' | 'pending';
  /**
   * Safety-first guardrails (all optional; a guardrail is only enforced when
   * its inputs are supplied, so pure unit tests can exercise one at a time):
   * - consecutiveLossesToday: consecutive losing closed trades today (Lagos
   *   day); >= 2 pauses new entries for the day.
   * - currentSpreadPips + spreadP90ThresholdPips: current spread vs the
   *   measured p90 for the pair; trading wider than p90 is refused, and a
   *   threshold with no current reading is refused too (never trade blind).
   * - dayStartEquityUsd: equity at the start of the Lagos day; a fall of
   *   USD 10+ from it (realised + unrealised) pauses new entries.
   */
  consecutiveLossesToday?: number;
  currentSpreadPips?: number | null;
  spreadP90ThresholdPips?: number | null;
  dayStartEquityUsd?: number | null;
}

export interface MandateActions {
  /** This specific intent must not be placed. */
  blockNewTrade: boolean;
  /** Stop opening any new trades (window closed, profit lock, or loss cap). */
  stopNewTrades: boolean;
  /** Cancel resting pending orders (profit lock, loss cap, or floor already at risk). */
  cancelPendingOrders: boolean;
  /** Close remaining open positions (loss cap / equity floor reached). */
  closeOpenPositions: boolean;
  /** Pause the mandate until Isaac explicitly resets the loss budget. */
  pauseMandate: boolean;
}

export interface OrderIntentValidation {
  ok: boolean;
  /** Every blocking reason found; empty when ok. */
  reasons: string[];
  /** Machine-readable codes parallel to reasons. */
  codes: string[];
  riskReward: number | null;
  existingRiskUsd: number;
  totalPlannedRiskUsd: number;
  /** Equity if every stop (existing + this intent) is hit. */
  worstCaseEquityUsd: number | null;
  remainingLossBudgetUsd: number | null;
  profitLockActive: boolean;
  lossCapBreached: boolean;
  /** Intraday drawdown from the day's open equity, when dayStartEquityUsd was supplied. */
  intradayDrawdownUsd: number | null;
  consecutiveLossesToday: number;
  actions: MandateActions;
  tradingWindow: TradingWindow;
}

/** Reward:risk from prices, or null when SL/TP are not on the correct sides. */
export function riskRewardRatio(side: TradeSideInput, entry: number, sl: number, tp: number): number | null {
  const normalized = normalizeSide(side);
  if (!normalized || ![entry, sl, tp].every((v) => Number.isFinite(v) && v > 0)) return null;
  const risk = normalized === 'buy' ? entry - sl : sl - entry;
  const reward = normalized === 'buy' ? tp - entry : entry - tp;
  if (risk <= 0 || reward <= 0) return null;
  return reward / risk;
}

const usd = (n: number): string => `USD ${n.toFixed(2)}`;

// ---------------------------------------------------------------------------
// Safety-first guardrails (pure helpers; validateOrderIntent enforces them)
// ---------------------------------------------------------------------------

export type UsdDirection = 'long' | 'short';

/**
 * Which way a trade bets the US dollar. Every mandate pair is a USD pair, so
 * every trade is a USD bet: buying USDJPY/USDCAD/USDCHF is long USD, buying
 * EURUSD/GBPUSD/AUDUSD/NZDUSD is short USD (and sells are the reverse).
 * Returns null for a non-USD pair or an unparseable side.
 */
export function usdDirectionFor(symbol: string, side: TradeSideInput | string): UsdDirection | null {
  const s = normalizeSymbol(symbol);
  const dir = normalizeSide(side);
  if (!dir || s.length < 6) return null;
  const base = s.slice(0, 3);
  const quote = s.slice(3, 6);
  if (base === 'USD') return dir === 'buy' ? 'long' : 'short';
  if (quote === 'USD') return dir === 'buy' ? 'short' : 'long';
  return null;
}

/** Counts of USD-long / USD-short exposures. Exposures without a known side are not counted. */
export function usdDirectionCounts(exposures: Exposure[]): { long: number; short: number } {
  let long = 0;
  let short = 0;
  for (const e of exposures) {
    if (e.side === undefined) continue;
    const d = usdDirectionFor(e.symbol, e.side);
    if (d === 'long') long++;
    else if (d === 'short') short++;
  }
  return { long, short };
}

export interface SpreadGuardCheck {
  ok: boolean;
  reason: string | null;
}

/** No trade when the current spread is wider than the measured p90 for the pair; never trade blind. */
export function spreadGuardCheck(
  currentSpreadPips: number | null | undefined,
  thresholdPips: number | null | undefined,
): SpreadGuardCheck {
  if (thresholdPips === undefined || thresholdPips === null) return { ok: true, reason: null };
  if (!Number.isFinite(thresholdPips) || thresholdPips < 0) {
    return { ok: false, reason: 'spread p90 threshold is invalid; do not trade without a verified spread threshold' };
  }
  if (currentSpreadPips === undefined || currentSpreadPips === null || !Number.isFinite(currentSpreadPips)) {
    return {
      ok: false,
      reason: `current spread for the pair is unknown (p90 threshold ${thresholdPips.toFixed(2)} pips); do not trade without a live spread reading`,
    };
  }
  if (currentSpreadPips < 0) return { ok: false, reason: 'current spread is negative; quote data is corrupt, do not trade' };
  if (currentSpreadPips > thresholdPips + EPS) {
    return {
      ok: false,
      reason: `current spread ${currentSpreadPips.toFixed(2)} pips is wider than the measured p90 ${thresholdPips.toFixed(2)} pips; wait for spreads to normalise`,
    };
  }
  return { ok: true, reason: null };
}

/** No new entry after MAX_CONSECUTIVE_LOSSES_PER_DAY consecutive losses today. */
export function lossStreakCheck(consecutiveLossesToday: number | undefined): { ok: boolean; reason: string | null } {
  if (consecutiveLossesToday === undefined) return { ok: true, reason: null };
  if (!Number.isFinite(consecutiveLossesToday) || consecutiveLossesToday < 0) {
    return { ok: false, reason: 'consecutive-losses count is invalid; do not trade without a verified daily loss streak' };
  }
  if (consecutiveLossesToday >= MAX_CONSECUTIVE_LOSSES_PER_DAY) {
    return {
      ok: false,
      reason: `${consecutiveLossesToday} consecutive losing trades today (limit ${MAX_CONSECUTIVE_LOSSES_PER_DAY}); daily loss-streak pause — no new entries for the rest of the day`,
    };
  }
  return { ok: true, reason: null };
}

export interface IntradayDrawdownCheck {
  ok: boolean;
  /** dayStartEquityUsd - equityUsd, when both are known; null otherwise. */
  drawdownUsd: number | null;
  reason: string | null;
}

/** Pause new entries once equity has fallen MAX_INTRADAY_DRAWDOWN_USD from the day's open (realised + unrealised). */
export function intradayDrawdownCheck(
  dayStartEquityUsd: number | null | undefined,
  equityUsd: number,
): IntradayDrawdownCheck {
  if (dayStartEquityUsd === undefined || dayStartEquityUsd === null) {
    return { ok: true, drawdownUsd: null, reason: null };
  }
  if (!Number.isFinite(dayStartEquityUsd) || dayStartEquityUsd <= 0) {
    return { ok: false, drawdownUsd: null, reason: 'day-start equity is invalid; do not trade without a verified intraday baseline' };
  }
  const drawdownUsd = dayStartEquityUsd - equityUsd;
  if (drawdownUsd >= MAX_INTRADAY_DRAWDOWN_USD - EPS) {
    return {
      ok: false,
      drawdownUsd,
      reason: `intraday drawdown ${usd(drawdownUsd)} from the day's open equity ${usd(dayStartEquityUsd)} reached the ${usd(MAX_INTRADAY_DRAWDOWN_USD)} pause; no new entries for the rest of the day`,
    };
  }
  return { ok: true, drawdownUsd, reason: null };
}

/**
 * Streak-aware risk (Option 1, 2026-12-17): after a losing trade today, the
 * next trade risks half the base amount (USD 2 -> USD 1), never below USD 1.
 * The 2-loss daily pause still applies on top, so the worst a day can cost
 * from new entries is USD 2 + USD 1 = USD 3 before the pause — instead of
 * USD 4 at flat USD 2 risk. This buys survival time; it does NOT fix a
 * strategy whose losing streaks run 5-6 long. Only shorter streaks (better
 * entries) do that. Pure: callers pass the day's consecutive-loss count.
 */
export function streakAwareRiskUsd(consecutiveLossesToday: number, baseRiskUsd: number = MAX_RISK_PER_TRADE_USD): number {
  if (!Number.isFinite(consecutiveLossesToday) || consecutiveLossesToday <= 0) return baseRiskUsd;
  if (!Number.isFinite(baseRiskUsd) || baseRiskUsd <= 0) return MAX_RISK_PER_TRADE_USD;
  return Math.max(1, baseRiskUsd / 2);
}

export function validateOrderIntent(intent: OrderIntent): OrderIntentValidation {
  const reasons: string[] = [];
  const codes: string[] = [];
  const block = (code: string, reason: string): void => {
    codes.push(code);
    reasons.push(reason);
  };

  const symbol = normalizeSymbol(intent.symbol);
  const side = normalizeSide(intent.side);
  const openPositions = intent.openPositions ?? [];
  const pendingOrders = intent.pendingOrders ?? [];
  const tradingWindow = isTradingWindow(intent.now);

  // Instrument / direction / prices / RR.
  if (!isAllowedSymbol(symbol)) {
    block('symbol_not_allowed', `${symbol || '(blank)'} is not one of the 7 allowed majors (${ALLOWED_SYMBOLS.join(', ')})`);
  }
  if (!side) block('side_invalid', `side "${String(intent.side)}" is not buy/sell`);
  const pricesValid = [intent.entry, intent.sl, intent.tp].every((v) => Number.isFinite(v) && v > 0);
  if (!pricesValid) block('prices_invalid', 'entry, SL and TP must all be positive finite prices (SL/TP always required)');
  const riskReward = pricesValid && side ? riskRewardRatio(side, intent.entry, intent.sl, intent.tp) : null;
  if (pricesValid && side && riskReward === null) {
    block(
      'sl_tp_wrong_side',
      side === 'buy'
        ? 'for a buy, SL must be below entry and TP above entry'
        : 'for a sell, SL must be above entry and TP below entry',
    );
  }
  if (riskReward !== null && riskReward < MIN_RISK_REWARD - EPS) {
    block('rr_below_minimum', `reward:risk ${riskReward.toFixed(2)} is below the minimum 1:${MIN_RISK_REWARD}`);
  }

  // Planned risk for this trade.
  const planned = intent.plannedRiskUsd;
  if (!Number.isFinite(planned) || planned <= 0) {
    block('planned_risk_invalid', 'plannedRiskUsd must be a positive finite USD amount');
  } else if (planned > MAX_RISK_PER_TRADE_USD + EPS) {
    block('planned_risk_above_cap', `planned risk ${usd(planned)} exceeds the ${usd(MAX_RISK_PER_TRADE_USD)} per-trade cap`);
  }
  const equityValid = Number.isFinite(intent.equity) && intent.equity > 0;
  if (!equityValid) {
    block('equity_invalid', 'equity must be a positive finite USD amount; if equity cannot be verified, do not trade');
  } else if (Number.isFinite(planned) && planned > (intent.equity * MAX_RISK_PCT_OF_EQUITY) / 100 + EPS) {
    block(
      'planned_risk_above_equity_pct',
      `planned risk ${usd(planned)} exceeds ${MAX_RISK_PCT_OF_EQUITY}% of equity ${usd(intent.equity)}`,
    );
  }

  // Existing book: counts, duplicates, per-exposure sanity.
  if (openPositions.length > MAX_OPEN_POSITIONS) {
    block('too_many_open_positions', `${openPositions.length} open positions already exceed the maximum ${MAX_OPEN_POSITIONS}`);
  }
  if (pendingOrders.length > MAX_PENDING_ORDERS) {
    block('too_many_pending_orders', `${pendingOrders.length} pending orders already exceed the maximum ${MAX_PENDING_ORDERS}`);
  }
  if (openPositions.length + pendingOrders.length >= MAX_TOTAL_EXPOSURES) {
    block(
      'exposure_slots_full',
      `${openPositions.length} open + ${pendingOrders.length} pending already fill the ${MAX_TOTAL_EXPOSURES} exposure slots ` +
        `(max ${MAX_OPEN_POSITIONS} positions / ${MAX_PENDING_ORDERS} pending; a pending fill must never create a fourth position)`,
    );
  }
  let existingRiskUsd = 0;
  for (const [label, book] of [
    ['open position', openPositions],
    ['pending order', pendingOrders],
  ] as const) {
    for (const exposure of book) {
      const exposureSymbol = normalizeSymbol(exposure.symbol);
      if (!isAllowedSymbol(exposureSymbol)) {
        block('existing_symbol_not_allowed', `existing ${label} on ${exposureSymbol || '(blank)'} is outside the 7 allowed majors`);
      }
      if (exposureSymbol === symbol && symbol !== '') {
        block(
          'duplicate_symbol',
          `an ${label} already exists on ${symbol}; one exposure per pair and never a pending order plus an open position on the same pair`,
        );
      }
      if (!Number.isFinite(exposure.riskUsd) || exposure.riskUsd < 0) {
        block('existing_risk_invalid', `existing ${label} on ${exposureSymbol} has invalid riskUsd; verify exposure before trading`);
      } else {
        existingRiskUsd += exposure.riskUsd;
        if (exposure.riskUsd > MAX_RISK_PER_TRADE_USD + EPS) {
          block(
            'existing_risk_above_cap',
            `existing ${label} on ${exposureSymbol} risks ${usd(exposure.riskUsd)}, above the ${usd(MAX_RISK_PER_TRADE_USD)} per-trade cap`,
          );
        }
      }
    }
  }

  // Total planned risk and worst-case floor (pending counts exactly as filled).
  const plannedForTotals = Number.isFinite(planned) && planned > 0 ? planned : 0;
  const totalPlannedRiskUsd = existingRiskUsd + plannedForTotals;
  if (totalPlannedRiskUsd > MAX_TOTAL_RISK_USD + EPS) {
    block(
      'total_risk_above_cap',
      `total planned risk ${usd(totalPlannedRiskUsd)} (existing ${usd(existingRiskUsd)} + new ${usd(plannedForTotals)}) ` +
        `exceeds the ${usd(MAX_TOTAL_RISK_USD)} total cap`,
    );
  }
  const worstCaseEquityUsd = equityValid ? intent.equity - totalPlannedRiskUsd : null;
  const existingWorstCaseEquityUsd = equityValid ? intent.equity - existingRiskUsd : null;
  if (worstCaseEquityUsd !== null && worstCaseEquityUsd < EQUITY_FLOOR_USD - EPS) {
    block(
      'worst_case_below_floor',
      `worst-case equity ${usd(worstCaseEquityUsd)} if every stop is hit would breach the ${usd(EQUITY_FLOOR_USD)} floor ` +
        `(${usd(BASELINE_EQUITY_USD)} baseline - ${usd(TOTAL_LOSS_CAP_USD)} total loss cap)`,
    );
  }

  // Profit lock and loss cap, with their mandated actions.
  const profitLockActive = Number.isFinite(intent.dailyRealizedPnl) && intent.dailyRealizedPnl >= DAILY_PROFIT_LOCK_USD - EPS;
  if (!Number.isFinite(intent.dailyRealizedPnl)) {
    block('daily_pnl_invalid', 'dailyRealizedPnl must be finite; if realised P/L cannot be verified, do not trade');
  }
  if (profitLockActive) {
    block(
      'profit_lock',
      `daily realised profit ${usd(intent.dailyRealizedPnl)} reached the ${usd(DAILY_PROFIT_LOCK_USD)} profit lock; ` +
        'stop opening new trades for today and cancel pending orders',
    );
  }
  const lossCapBreached = equityValid && intent.equity <= EQUITY_FLOOR_USD + EPS;
  if (lossCapBreached) {
    block(
      'loss_cap_breached',
      `equity ${usd(intent.equity)} is at/below the ${usd(EQUITY_FLOOR_USD)} floor (${usd(TOTAL_LOSS_CAP_USD)} total loss cap from the ` +
        `${usd(BASELINE_EQUITY_USD)} baseline); stop new trades, cancel pending orders, close open positions and pause the mandate ` +
        'until Isaac explicitly resets the loss budget',
    );
  }

  // Lagos window.
  if (!tradingWindow.allowed) block('outside_trading_window', tradingWindow.reason);

  // Safety-first guardrails (capital protection first).
  const spread = spreadGuardCheck(intent.currentSpreadPips, intent.spreadP90ThresholdPips);
  if (!spread.ok) {
    block(
      intent.currentSpreadPips === undefined || intent.currentSpreadPips === null
        ? 'spread_unverified'
        : 'spread_above_p90',
      spread.reason as string,
    );
  }
  const streak = lossStreakCheck(intent.consecutiveLossesToday);
  if (!streak.ok) block('loss_streak_pause', streak.reason as string);
  const drawdown = intradayDrawdownCheck(intent.dayStartEquityUsd, intent.equity);
  if (!drawdown.ok) block('intraday_drawdown_pause', drawdown.reason as string);
  // Correlation guard: at most one USD-long and one USD-short exposure at once.
  // Exposures without a known side are not counted (the live scan and the
  // backtester always supply sides); a counted exposure can never be hidden.
  if (side) {
    const counts = usdDirectionCounts([...openPositions, ...pendingOrders]);
    const newDirection = usdDirectionFor(symbol, side);
    if (newDirection === 'long' && counts.long >= MAX_USD_LONG_EXPOSURES) {
      block(
        'usd_direction_cap',
        `already ${counts.long} USD-long exposure(s); max ${MAX_USD_LONG_EXPOSURES} USD-long at once — a ${symbol} ${side} would add a second USD-long bet`,
      );
    }
    if (newDirection === 'short' && counts.short >= MAX_USD_SHORT_EXPOSURES) {
      block(
        'usd_direction_cap',
        `already ${counts.short} USD-short exposure(s); max ${MAX_USD_SHORT_EXPOSURES} USD-short at once — a ${symbol} ${side} would add a second USD-short bet`,
      );
    }
  }

  const floorAlreadyAtRisk =
    existingWorstCaseEquityUsd !== null && existingWorstCaseEquityUsd < EQUITY_FLOOR_USD - EPS;
  // A day-pause guardrail (loss streak / intraday drawdown) stops new trades
  // for the rest of the day; a wide spread only blocks this one intent.
  const dayPaused = !streak.ok || !drawdown.ok;
  const actions: MandateActions = {
    blockNewTrade: reasons.length > 0,
    stopNewTrades: profitLockActive || lossCapBreached || !tradingWindow.allowed || dayPaused,
    cancelPendingOrders:
      pendingOrders.length > 0 && (profitLockActive || lossCapBreached || floorAlreadyAtRisk),
    closeOpenPositions: lossCapBreached && openPositions.length > 0,
    pauseMandate: lossCapBreached,
  };

  return {
    ok: reasons.length === 0,
    reasons,
    codes,
    riskReward,
    existingRiskUsd,
    totalPlannedRiskUsd,
    worstCaseEquityUsd,
    remainingLossBudgetUsd: equityValid ? intent.equity - EQUITY_FLOOR_USD : null,
    profitLockActive,
    lossCapBreached,
    intradayDrawdownUsd: drawdown.drawdownUsd,
    consecutiveLossesToday:
      Number.isFinite(intent.consecutiveLossesToday) && (intent.consecutiveLossesToday as number) >= 0
        ? (intent.consecutiveLossesToday as number)
        : 0,
    actions,
    tradingWindow,
  };
}

// ---------------------------------------------------------------------------
// USD-risk position sizing
// ---------------------------------------------------------------------------

export interface SizeForUsdRiskInput {
  /** USD to risk; must be > 0 and <= USD 2. Refused, never silently clamped. */
  riskUsd: number;
  stopPips: number;
  /** USD value of one pip for ONE unit (account currency is USD). */
  pipValuePerUnit: number;
  minUnits: number;
  stepUnits: number;
  maxUnits: number;
}

export type SizeForUsdRiskResult =
  | {
      ok: true;
      units: number;
      lots: number;
      /** Actual planned risk at the rounded-down size; always <= riskUsd. */
      plannedRiskUsd: number;
      riskUsd: number;
      stopPips: number;
    }
  | { ok: false; reason: string; minRiskUsd?: number };

/**
 * Size from a USD risk budget, rounding DOWN to the broker volume step so
 * rounding can never add risk. If even the minimum size would risk more than
 * the budget, the trade is refused rather than taken oversized.
 */
export function sizeForUsdRisk(input: SizeForUsdRiskInput): SizeForUsdRiskResult {
  const { riskUsd, stopPips, pipValuePerUnit, minUnits, stepUnits, maxUnits } = input;
  if (!Number.isFinite(riskUsd) || riskUsd <= 0) {
    return { ok: false, reason: 'riskUsd must be a positive finite USD amount' };
  }
  if (riskUsd > MAX_RISK_PER_TRADE_USD + EPS) {
    return {
      ok: false,
      reason: `riskUsd ${usd(riskUsd)} exceeds the ${usd(MAX_RISK_PER_TRADE_USD)} per-trade cap; refusing rather than clamping`,
    };
  }
  if (![stopPips, pipValuePerUnit, minUnits, stepUnits, maxUnits].every((v) => Number.isFinite(v) && v > 0)) {
    return { ok: false, reason: 'stopPips, pipValuePerUnit, minUnits, stepUnits and maxUnits must all be positive and finite' };
  }
  if (maxUnits < minUnits) return { ok: false, reason: 'maxUnits is below minUnits; broker volume limits are inconsistent' };

  const riskPerUnit = stopPips * pipValuePerUnit;
  const minRiskUsd = minUnits * riskPerUnit;
  if (minRiskUsd > riskUsd + EPS) {
    return {
      ok: false,
      reason:
        `minimum size ${minUnits} units would risk ${usd(minRiskUsd)} at a ${stopPips}-pip stop, above the ${usd(riskUsd)} budget; ` +
        'refusing the trade instead of over-risking',
      minRiskUsd,
    };
  }

  const rawUnits = riskUsd / riskPerUnit;
  // Volumes step up from the minimum: min, min+step, min+2*step, ...
  let units = minUnits + Math.floor((rawUnits - minUnits) / stepUnits + 1e-9) * stepUnits;
  if (units > maxUnits) {
    units = minUnits + Math.floor((maxUnits - minUnits) / stepUnits + 1e-9) * stepUnits;
  }
  units = Number(units.toFixed(10));
  if (units < minUnits) {
    return { ok: false, reason: 'no valid volume step fits within min/max units at this risk budget', minRiskUsd };
  }
  const plannedRiskUsd = units * riskPerUnit;
  return {
    ok: true,
    units,
    lots: units / 100_000,
    plannedRiskUsd,
    riskUsd: plannedRiskUsd,
    stopPips,
  };
}

// ---------------------------------------------------------------------------
// Pending-order cancellation
// ---------------------------------------------------------------------------

export interface PendingOrderLike {
  symbol?: string;
  /** Verified broker expiry, epoch ms. Missing/invalid means cancel. */
  expiresAtMs?: number | null;
  expiryMs?: number | null;
  expiresAt?: TimeInput | string | null;
}

export interface PendingCancelContext {
  now: TimeInput;
  invalidated?: boolean;
  trendFlipped?: boolean;
  blackoutApproaching?: boolean;
  profitLock?: boolean;
  lossCap?: boolean;
}

export interface PendingCancelDecision {
  cancel: boolean;
  reasons: string[];
  codes: string[];
}

function pendingExpiryMs(order: PendingOrderLike): number | null {
  if (typeof order.expiresAtMs === 'number') return order.expiresAtMs;
  if (typeof order.expiryMs === 'number') return order.expiryMs;
  if (order.expiresAt instanceof Date) return order.expiresAt.getTime();
  if (typeof order.expiresAt === 'number') return order.expiresAt;
  if (typeof order.expiresAt === 'string') {
    const parsed = Date.parse(order.expiresAt);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Re-verify a resting pending order at each scan. Cancel on invalidation,
 * trend flip, approaching blackout, profit lock, loss cap, a missing/expired/
 * non-compliant expiry, or outside the Lagos window (never overnight/weekend).
 */
export function pendingCancelDecision(
  order: PendingOrderLike,
  ctx: PendingCancelContext,
): PendingCancelDecision {
  const reasons: string[] = [];
  const codes: string[] = [];
  const add = (code: string, reason: string): void => {
    codes.push(code);
    reasons.push(reason);
  };
  const nowMs = toMs(ctx.now);

  if (order.symbol !== undefined && !isAllowedSymbol(order.symbol)) {
    add('symbol_not_allowed', `${normalizeSymbol(order.symbol)} is outside the 7 allowed majors`);
  }
  if (ctx.invalidated) add('invalidated', 'zone/structure invalidated');
  if (ctx.trendFlipped) add('trend_flipped', 'higher-timeframe trend flipped against the pending order');
  if (ctx.blackoutApproaching) add('blackout_approaching', 'high-impact news blackout approaching for a currency in the pair');
  if (ctx.profitLock) add('profit_lock', `daily ${usd(DAILY_PROFIT_LOCK_USD)} profit lock reached; cancel pending orders`);
  if (ctx.lossCap) add('loss_cap', `${usd(TOTAL_LOSS_CAP_USD)} total loss cap / ${usd(EQUITY_FLOOR_USD)} floor reached; cancel pending orders`);

  const window = isTradingWindow(nowMs);
  if (!window.allowed) add('outside_trading_window', window.reason);

  const expiryMs = pendingExpiryMs(order);
  if (expiryMs === null || !Number.isFinite(expiryMs)) {
    add(
      'missing_expiry',
      'pending order has no verified compliant expiry; cancel it (or set and verify one) before considering any new entry',
    );
  } else {
    if (expiryMs <= nowMs) add('expiry_reached', 'pending order expiry has been reached');
    // Latest expiry allowed today, even if that moment has already passed.
    const lagos = lagosParts(nowMs);
    if (lagos.weekday >= 1 && lagos.weekday <= 5) {
      const boundary =
        lagos.weekday === 5
          ? lagosDayAtHourMs(lagos, FRIDAY_NEW_ENTRY_CUTOFF_HOUR_LAGOS)
          : lagosDayAtHourMs(lagos, TRADING_END_HOUR_LAGOS);
      const latestAllowed = boundary - PENDING_EXPIRY_BUFFER_MINUTES * MINUTE_MS;
      if (expiryMs > latestAllowed + EPS) {
        add(
          'expiry_not_compliant',
          `expiry ${new Date(expiryMs).toISOString()} is later than 5 minutes before the ` +
            `${lagos.weekday === 5 ? 'Friday 20:00' : '21:00'} Africa/Lagos boundary; cancel rather than leave it resting`,
        );
      }
    }
  }

  return { cancel: reasons.length > 0, reasons, codes };
}
