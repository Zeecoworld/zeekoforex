/**
 * Intelligence upgrade (2026-12-19) — a NEW, separate, disabled-by-default
 * layer on top of the 2 frozen strategies. It NEVER changes the existing
 * passing rules: a rule set only gets this behaviour when its stored
 * parameters carry `intelligence: { enabled: true, ... }`, written by the
 * server (create-mandate-rule-set) and judged by its own one-shot
 * backtest. A fixed-SL/TP PASS does not carry over to an intelligence
 * version, and an intelligence PASS does not change the fixed version.
 *
 * Three pieces, all pure and deterministic (no I/O, `now` injected):
 *  1. Trade management — breakeven at 1R, trailing stop from 1.5R, early
 *     close on HTF trend flip or an imminent high-impact news blackout.
 *  2. Multi-timeframe direction filter + setup-quality score (0-6) with a
 *     tunable threshold — entries only when direction aligns and quality
 *     passes, otherwise WAIT. HARD RULE (Isaac, 2026-12-19): buy only in
 *     an uptrend, sell only in a downtrend — never counter-trend. A long
 *     needs D1/H4/H1 up or at minimum not down; a short needs them down
 *     or at minimum not up. Any scored timeframe against the trade
 *     rejects the setup, recorded as "counter-trend" in the daily
 *     summary. Honest consequence: this is strict for mean reversion,
 *     whose entries fade a short-term move — in a range the timeframes
 *     read flat and pass, but a sharp move to the band edge can read as
 *     a trend and block the entry. The backtest verdict will say whether
 *     enough trades survive; if it fails on sample size, that is the
 *     rule working as specified, not a bug to loosen.
 *  3. Skip categorisation for the daily summary (lib/daily-summary.ts).
 *
 * Deliberately self-contained: the small ATR / Lagos-clock / blackout
 * helpers below mirror netlify/lib/two-strategies.ts on purpose, so this
 * module imports only TYPES from it and there is no runtime import cycle
 * (two-strategies.ts imports the runtime helpers from here).
 * Africa/Lagos is UTC+1 year-round (no DST).
 */
import type { Bar } from './bars';
import type { CalendarEventLike, Side } from './two-strategies';

// ---------------------------------------------------------------------------
// Options + validation (server-side; the browser never builds these)
// ---------------------------------------------------------------------------

export interface IntelligenceOptions {
  enabled: boolean;
  /** Move stop to breakeven once price moves this many R in favour. */
  breakevenAtR: number;
  /** Start trailing once price moves this many R in favour. */
  trailAtR: number;
  /** Trailing stop distance behind the best favourable extreme, in pips. */
  trailDistancePips: number;
  /** Close early when H4 AND D1 both flip against the position. */
  closeOnTrendFlip: boolean;
  /** Close early when a high-impact event for the pair starts within 30 minutes. */
  closeBeforeBlackout: boolean;
  /** Minimum setup-quality score (0-6) for a new entry. */
  minQualityScore: number;
  /**
   * Support/resistance (2026-12-19): entries must sit at/near a valid
   * swing level, the stop goes beyond the level that invalidates the
   * idea, and the target must sit before the opposing level. When false,
   * the rest of the upgrade still runs without the level checks.
   */
  supportResistance: boolean;
  /** Entry must be within this many pips of a swing level. */
  levelProximityPips: number;
  /** Stop sits this many pips beyond the invalidating level; the target must clear the opposing level by this much. */
  levelBufferPips: number;
  /** Swing detection window: a swing high/low beats the N bars either side. */
  levelSwingBars: number;
}

export const DEFAULT_INTELLIGENCE_OPTIONS: IntelligenceOptions = {
  enabled: false,
  breakevenAtR: 1,
  trailAtR: 1.5,
  trailDistancePips: 10,
  closeOnTrendFlip: true,
  closeBeforeBlackout: true,
  minQualityScore: 3,
  supportResistance: true,
  levelProximityPips: 15,
  levelBufferPips: 2,
  levelSwingBars: 2,
};

/** What the UI checkbox writes: defaults, switched on. */
export const ENABLED_INTELLIGENCE_DEFAULTS: IntelligenceOptions = {
  ...DEFAULT_INTELLIGENCE_OPTIONS,
  enabled: true,
};

const RANGES: Record<'breakevenAtR' | 'trailAtR' | 'trailDistancePips' | 'minQualityScore' | 'levelProximityPips' | 'levelBufferPips', [number, number]> = {
  breakevenAtR: [0.5, 2],
  trailAtR: [1, 3],
  trailDistancePips: [5, 30],
  minQualityScore: [0, 6],
  levelProximityPips: [5, 30],
  levelBufferPips: [0, 5],
};

/** Validate a browser-supplied intelligence payload. Unknown keys are rejected; invalid values are rejected, never silently replaced. */
export function validateIntelligenceOptions(input: unknown): { ok: true; options: IntelligenceOptions } | { ok: false; error: string } {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'intelligence options must be an object' };
  }
  const raw = input as Record<string, unknown>;
  const allowed = new Set(['enabled', 'breakevenAtR', 'trailAtR', 'trailDistancePips', 'closeOnTrendFlip', 'closeBeforeBlackout', 'minQualityScore', 'supportResistance', 'levelProximityPips', 'levelBufferPips', 'levelSwingBars']);
  for (const k of Object.keys(raw)) {
    if (!allowed.has(k)) return { ok: false, error: `unknown intelligence option: ${k}` };
  }
  const merged = { ...DEFAULT_INTELLIGENCE_OPTIONS };
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') return { ok: false, error: 'intelligence.enabled must be true or false' };
    merged.enabled = raw.enabled;
  }
  for (const key of Object.keys(RANGES) as Array<keyof typeof RANGES>) {
    const v = raw[key];
    if (v === undefined) continue;
    if (typeof v !== 'number' || !Number.isFinite(v)) return { ok: false, error: `intelligence.${key} must be a number` };
    if (key === 'minQualityScore' && !Number.isInteger(v)) return { ok: false, error: 'intelligence.minQualityScore must be a whole number' };
    const [lo, hi] = RANGES[key] as [number, number];
    if (v < lo || v > hi) return { ok: false, error: `intelligence.${key} must be between ${lo} and ${hi} (got ${v})` };
    (merged as unknown as Record<string, number>)[key] = v;
  }
  for (const key of ['closeOnTrendFlip', 'closeBeforeBlackout', 'supportResistance'] as const) {
    const v = raw[key];
    if (v === undefined) continue;
    if (typeof v !== 'boolean') return { ok: false, error: `intelligence.${key} must be true or false` };
    merged[key] = v;
  }
  if (raw.levelSwingBars !== undefined) {
    const v = raw.levelSwingBars;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 5) {
      return { ok: false, error: 'intelligence.levelSwingBars must be a whole number between 1 and 5' };
    }
    merged.levelSwingBars = v;
  }
  if (merged.trailAtR < merged.breakevenAtR) {
    return { ok: false, error: `intelligence.trailAtR (${merged.trailAtR}) must not be below breakevenAtR (${merged.breakevenAtR})` };
  }
  return { ok: true, options: merged };
}

/**
 * Read intelligence options off a rule set's stored parameters.
 * Absent -> null (plain fixed-SL/TP rules, behaviour unchanged).
 * Present but invalid -> null (never silently enable a malformed value;
 * rule sets are server-validated at creation, so this should not happen).
 */
export function intelligenceFromParameters(parameters: unknown): IntelligenceOptions | null {
  if (!parameters || typeof parameters !== 'object') return null;
  const raw = (parameters as { intelligence?: unknown }).intelligence;
  if (raw === undefined) return null;
  const checked = validateIntelligenceOptions(raw);
  return checked.ok ? checked.options : null;
}

export function describeIntelligenceOptions(o: IntelligenceOptions): string {
  return (
    `intelligence: breakeven at ${o.breakevenAtR}R, trail from ${o.trailAtR}R / ${o.trailDistancePips}p` +
    `${o.closeOnTrendFlip ? ', close on HTF flip' : ''}${o.closeBeforeBlackout ? ', close before news' : ''}` +
    `, quality >= ${o.minQualityScore}/6` +
    (o.supportResistance ? `, S/R levels (entry within ${o.levelProximityPips}p, stop beyond invalidating level, target before opposing level)` : ', no S/R level checks')
  );
}

// ---------------------------------------------------------------------------
// Small local helpers (mirrors of two-strategies.ts, kept local to avoid a
// runtime import cycle — see the header note)
// ---------------------------------------------------------------------------

const LAGOS_OFFSET_MS = 3_600_000; // UTC+1, no DST

function lagosHourMinute(now: number): { hour: number; minute: number } {
  const d = new Date(now + LAGOS_OFFSET_MS);
  return { hour: d.getUTCHours(), minute: d.getUTCMinutes() };
}

/** Wilder ATR (last value), in price units. Null when not enough bars. */
function atrLastLocal(bars: Bar[], period = 14): number | null {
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

function isHighImpactLocal(e: CalendarEventLike): boolean {
  if (e.impact == null) return true;
  const v = String(e.impact).toLowerCase();
  return v === 'high' || v === '3';
}

function symbolCurrenciesLocal(symbol: string): string[] {
  const s = symbol.toUpperCase().replace(/[^A-Z]/g, '');
  return s.length >= 6 ? [s.slice(0, 3), s.slice(3, 6)] : [s];
}

/** A high-impact event for either currency of `symbol` starting within `withinMinutes` after `now`. */
export function imminentBlackoutLocal(
  symbol: string,
  events: CalendarEventLike[],
  now: number,
  withinMinutes = 30,
): CalendarEventLike | null {
  const ccys = symbolCurrenciesLocal(symbol);
  const span = withinMinutes * 60_000;
  for (const e of events) {
    if (!isHighImpactLocal(e)) continue;
    const t = e.time ?? e.timeMs ?? Number.NaN;
    if (!(t > now && t - now <= span)) continue;
    const ec = [...(e.currencies ?? []), ...(e.currency ? [e.currency] : [])].map((c) => c.toUpperCase());
    if (ec.length === 0 || ec.some((c) => ccys.includes(c))) return e;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 2. Multi-timeframe direction + setup quality
// ---------------------------------------------------------------------------

export type TfDirection = 'with' | 'flat' | 'against';

export interface HtfDirection {
  d1: TfDirection;
  h4: TfDirection;
  h1: TfDirection;
  /** Timeframes that had enough data to score. */
  scored: Array<'D1' | 'H4' | 'H1'>;
}

/**
 * Direction of one timeframe vs the trade side: the last close against the
 * close 10 bars ago, with a move smaller than 0.25x ATR(14) counted as
 * flat. Null when there are not enough bars to score honestly.
 */
export function tfDirection(bars: Bar[] | undefined, side: Side): TfDirection | null {
  if (!bars || bars.length < 25) return null;
  const atr = atrLastLocal(bars, 14);
  if (atr === null || atr <= 0) return null;
  const last = (bars[bars.length - 1] as Bar).close;
  const back = (bars[bars.length - 11] as Bar).close;
  const move = last - back;
  const flatBand = 0.25 * atr;
  if (Math.abs(move) < flatBand) return 'flat';
  const up = move > 0;
  const withTrend = (side === 'BUY' && up) || (side === 'SELL' && !up);
  return withTrend ? 'with' : 'against';
}

export function htfDirection(
  bars: { h1?: Bar[]; h4?: Bar[]; d1?: Bar[] },
  side: Side,
): HtfDirection {
  const d1 = tfDirection(bars.d1, side);
  const h4 = tfDirection(bars.h4, side);
  const h1 = tfDirection(bars.h1, side);
  const scored: Array<'D1' | 'H4' | 'H1'> = [];
  if (d1 !== null) scored.push('D1');
  if (h4 !== null) scored.push('H4');
  if (h1 !== null) scored.push('H1');
  // An unscored timeframe is "flat": it neither supports nor blocks the
  // trade, and the score says which timeframes were actually scored.
  return { d1: d1 ?? 'flat', h4: h4 ?? 'flat', h1: h1 ?? 'flat', scored };
}

export interface QualityComponent {
  label: string;
  points: number;
  max: number;
}

export interface SetupQuality {
  direction: HtfDirection;
  /** 0-2: 2 = every scored timeframe with the trade, 1 = majority with and none against. */
  directionPoints: number;
  qualityScore: number;
  maxQuality: number;
  components: QualityComponent[];
  passes: boolean;
}

export const MAX_QUALITY_SCORE = 6;

/**
 * Score a candidate entry 0-6. Components (each honest and measurable from
 * closed bars only):
 *  - direction alignment (0-2): D1/H4/H1 vs the trade side
 *  - risk vs H1 ATR (0-1): stop distance inside 0.5x-1.5x ATR — a stop far
 *    outside the market's normal range is either too tight (noise) or too
 *    wide (bad R:R for the move on offer)
 *  - session room (0-1): entry by 18:00 Lagos leaves >= 3h to reach 2R
 *    before the 21:00 flat-by close
 *  - volatility sanity (0-1): H1 ATR between 5 and 40 pips — not dead, not
 *    wild. Replaced by the S/R level-strength point when support/
 *    resistance is enabled (entry level tested at least twice).
 *  - market actually moving (0-1): at least 2 scored timeframes non-flat
 */
export function scoreSetup(args: {
  side: Side;
  riskPips: number;
  bars: { h1?: Bar[]; h4?: Bar[]; d1?: Bar[] };
  pipSize: number;
  now: number;
  options: IntelligenceOptions;
  /**
   * Support/resistance entry level (from applySupportResistance). When
   * present, the volatility-sanity point is replaced by a level-strength
   * point: 1 when the entry sits at a level tested at least twice.
   * Max quality stays 6 either way.
   */
  sr?: { entryLevel: SrLevel | null };
}): SetupQuality {
  const { side, riskPips, bars, pipSize, now, options } = args;
  const direction = htfDirection(bars, side);
  // Count honestly from the scored timeframes only.
  const scoredDirs = direction.scored.map((tf) => (tf === 'D1' ? direction.d1 : tf === 'H4' ? direction.h4 : direction.h1));
  const withCount = scoredDirs.filter((d) => d === 'with').length;
  const againstCount = scoredDirs.filter((d) => d === 'against').length;
  const directionPoints =
    scoredDirs.length > 0 && withCount === scoredDirs.length
      ? 2
      : withCount >= 2 && againstCount === 0
        ? 1
        : 0;

  const components: QualityComponent[] = [
    { label: `direction ${direction.scored.map((tf) => `${tf}:${direction[tf.toLowerCase() as 'd1' | 'h4' | 'h1']}`).join(' ')}`, points: directionPoints, max: 2 },
  ];

  const h1Atr = bars.h1 ? atrLastLocal(bars.h1, 14) : null;
  const h1AtrPips = h1Atr === null ? null : h1Atr / pipSize;
  const riskOk = h1AtrPips !== null && riskPips >= 0.5 * h1AtrPips && riskPips <= 1.5 * h1AtrPips;
  components.push({ label: `risk ${riskPips.toFixed(1)}p vs H1 ATR ${h1AtrPips?.toFixed(1) ?? 'n/a'}p`, points: riskOk ? 1 : 0, max: 1 });

  const { hour, minute } = lagosHourMinute(now);
  const sessionOk = hour * 60 + minute <= 18 * 60;
  components.push({ label: `session room (entry ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} Lagos)`, points: sessionOk ? 1 : 0, max: 1 });

  const volOk = h1AtrPips !== null && h1AtrPips >= 5 && h1AtrPips <= 40;
  if (args.sr) {
    const lvl = args.sr.entryLevel;
    components.push({
      label: lvl ? `S/R entry level ${lvl.price.toFixed(5)} (${lvl.kind}, ${lvl.touches} touches)` : 'S/R entry level none',
      points: lvl !== null && lvl.touches >= 2 ? 1 : 0,
      max: 1,
    });
  } else {
    components.push({ label: `H1 ATR ${h1AtrPips?.toFixed(1) ?? 'n/a'}p in 5-40p`, points: volOk ? 1 : 0, max: 1 });
  }

  const movingCount = scoredDirs.filter((d) => d !== 'flat').length;
  components.push({ label: `${movingCount}/${scoredDirs.length} timeframes moving`, points: movingCount >= 2 ? 1 : 0, max: 1 });

  const qualityScore = components.reduce((s, c) => s + c.points, 0);
  return {
    direction,
    directionPoints,
    qualityScore,
    maxQuality: MAX_QUALITY_SCORE,
    components,
    passes: qualityScore >= options.minQualityScore,
  };
}

// ---------------------------------------------------------------------------
// Support / resistance (2026-12-19) — swing levels from H1/H4 history
// ---------------------------------------------------------------------------

export interface SrLevel {
  price: number;
  kind: 'support' | 'resistance';
  /** Number of swing points merged into this level (a tested level). */
  touches: number;
  /** Last time a swing point touched this level, epoch ms. */
  lastTime: number;
}

/**
 * Swing high/low levels from closed bars. A swing high is a bar whose high
 * beats the N bars either side; a swing low the mirror. Nearby swings
 * (within clusterPips) merge into one level priced at the extreme that
 * held (highest high for resistance, lowest low for support), with
 * touches = merged swings. Levels are sorted by price; at most 12, most
 * touched first. Pure: closed bars only, no lookahead.
 */
export function findSwingLevels(
  bars: Bar[] | undefined,
  pipSize: number,
  opts: { swingBars?: number; clusterPips?: number } = {},
): SrLevel[] {
  if (!bars || bars.length < 10) return [];
  const n = opts.swingBars ?? 2;
  const cluster = (opts.clusterPips ?? 10) * pipSize;
  const points: Array<{ price: number; kind: 'support' | 'resistance'; time: number }> = [];
  for (let i = n; i < bars.length - n; i++) {
    const b = bars[i] as Bar;
    let isHigh = true;
    let isLow = true;
    for (let j = i - n; j <= i + n; j++) {
      if (j === i) continue;
      const o = bars[j] as Bar;
      if (o.high > b.high) isHigh = false;
      if (o.low < b.low) isLow = false;
    }
    // A flat top/bottom shared by neighbours counts once (strict on one side).
    if (isHigh && b.high > (bars[i - 1] as Bar).high) points.push({ price: b.high, kind: 'resistance', time: b.time });
    if (isLow && b.low < (bars[i - 1] as Bar).low) points.push({ price: b.low, kind: 'support', time: b.time });
  }
  // Cluster by price (either kind: a level is a level; the kind comes from
  // the extreme that held most recently at that price).
  const sorted = [...points].sort((a, b) => a.price - b.price);
  const merged: Array<{ prices: number[]; highs: number[]; lows: number[]; times: number[]; kinds: Array<'support' | 'resistance'> }> = [];
  for (const p of sorted) {
    const last = merged[merged.length - 1];
    if (last && p.price - (last.prices[last.prices.length - 1] as number) <= cluster) {
      last.prices.push(p.price);
      last.times.push(p.time);
      last.kinds.push(p.kind);
      if (p.kind === 'resistance') last.highs.push(p.price);
      else last.lows.push(p.price);
    } else {
      merged.push({
        prices: [p.price],
        highs: p.kind === 'resistance' ? [p.price] : [],
        lows: p.kind === 'support' ? [p.price] : [],
        times: [p.time],
        kinds: [p.kind],
      });
    }
  }
  const levels: SrLevel[] = merged.map((m) => {
    const resistanceCount = m.kinds.filter((k) => k === 'resistance').length;
    const supportCount = m.kinds.length - resistanceCount;
    const kind = resistanceCount >= supportCount ? 'resistance' : 'support';
    return {
      price: kind === 'resistance' ? Math.max(...m.highs) : Math.min(...m.lows),
      kind,
      touches: m.prices.length,
      lastTime: Math.max(...m.times),
    };
  });
  levels.sort((a, b) => b.touches - a.touches || b.lastTime - a.lastTime);
  return levels.slice(0, 12).sort((a, b) => a.price - b.price);
}

/** Merge H1 + H4 levels, de-duplicating by price proximity (strongest wins). */
export function allSwingLevels(
  bars: { h1?: Bar[]; h4?: Bar[] },
  pipSize: number,
  options: IntelligenceOptions,
): SrLevel[] {
  const cluster = options.levelProximityPips * pipSize;
  const all = [
    ...findSwingLevels(bars.h1, pipSize, { swingBars: options.levelSwingBars }),
    ...findSwingLevels(bars.h4, pipSize, { swingBars: options.levelSwingBars }),
  ].sort((a, b) => a.price - b.price);
  const out: SrLevel[] = [];
  for (const l of all) {
    const near = out.find((o) => Math.abs(o.price - l.price) <= cluster);
    if (near) {
      if (l.touches > near.touches) {
        near.price = l.price;
        near.kind = l.kind;
        near.touches = Math.max(near.touches, l.touches);
      }
      near.lastTime = Math.max(near.lastTime, l.lastTime);
    } else {
      out.push({ ...l });
    }
  }
  return out;
}

export interface SrCheckResult {
  /** Null when the setup passes the level checks; otherwise the WAIT reason (names the level). */
  blocked: string | null;
  stopLoss: number;
  riskPips: number;
  takeProfit: number;
  entryLevel: SrLevel | null;
  invalidatingLevel: SrLevel | null;
  opposingLevel: SrLevel | null;
  levels: SrLevel[];
}

/**
 * Support/resistance placement for a candidate entry. Three rules, all
 * enforced here so the backtest and the live scan place identical stops:
 *  1. The entry must sit within levelProximityPips of a swing level —
 *     a trade with no level to lean on is skipped.
 *  2. The stop goes beyond the level that invalidates the idea (nearest
 *     support below a BUY, nearest resistance above a SELL), plus
 *     levelBufferPips. If the stop is already beyond it, it stays.
 *     Widening the stop raises riskPips, so the caller re-runs the risk
 *     gate on the returned riskPips.
 *  3. The 2R target must sit before the opposing level (nearest resistance
 *     above a BUY, nearest support below a SELL), minus the buffer —
 *     otherwise there is no room for 1:2 and the setup is skipped.
 * A blocked result names the level and its distance, so the daily summary
 * can say exactly which level killed the setup.
 */
export function applySupportResistance(args: {
  side: Side;
  entry: number;
  stopLoss: number;
  riskPips: number;
  rrTarget: number;
  bars: { h1?: Bar[]; h4?: Bar[] };
  pipSize: number;
  options: IntelligenceOptions;
}): SrCheckResult {
  const { side, entry, rrTarget, bars, pipSize, options } = args;
  const long = side === 'BUY';
  const proximity = options.levelProximityPips * pipSize;
  const buffer = options.levelBufferPips * pipSize;
  const levels = allSwingLevels(bars, pipSize, options);
  const fail = (blocked: string, partial: Partial<SrCheckResult>): SrCheckResult => ({
    blocked,
    stopLoss: args.stopLoss,
    riskPips: args.riskPips,
    takeProfit: long ? entry + rrTarget * args.riskPips * pipSize : entry - rrTarget * args.riskPips * pipSize,
    entryLevel: null,
    invalidatingLevel: null,
    opposingLevel: null,
    levels,
    ...partial,
  });

  // 1. Entry at/near a level.
  let entryLevel: SrLevel | null = null;
  let nearestDist = Number.POSITIVE_INFINITY;
  for (const l of levels) {
    const d = Math.abs(l.price - entry);
    if (d < nearestDist) nearestDist = d;
    if (d <= proximity && (entryLevel === null || d < Math.abs(entryLevel.price - entry))) entryLevel = l;
  }
  if (!entryLevel) {
    const nearest = levels.length
      ? levels.reduce((a, b) => (Math.abs(a.price - entry) < Math.abs(b.price - entry) ? a : b))
      : null;
    return fail(
      `no support/resistance level within ${options.levelProximityPips}p of entry ${entry.toFixed(5)} ` +
        (nearest
          ? `(nearest ${nearest.kind} ${nearest.price.toFixed(5)}, ${(nearestDist / pipSize).toFixed(1)}p away, ${nearest.touches} touches) — waiting for price to reach a level`
          : '(no swing levels found on H1/H4 yet)'),
      {},
    );
  }

  // 2. Stop beyond the invalidating level.
  let stopLoss = args.stopLoss;
  const invalidatingLevel = long
    ? levels.filter((l) => l.kind === 'support' && l.price < entry).sort((a, b) => b.price - a.price)[0] ?? null
    : levels.filter((l) => l.kind === 'resistance' && l.price > entry).sort((a, b) => a.price - b.price)[0] ?? null;
  if (invalidatingLevel) {
    const required = long ? invalidatingLevel.price - buffer : invalidatingLevel.price + buffer;
    if (long ? stopLoss > required : stopLoss < required) stopLoss = required;
  }
  const riskPips = Math.abs(entry - stopLoss) / pipSize;

  // 3. Target before the opposing level.
  const takeProfit = long ? entry + rrTarget * riskPips * pipSize : entry - rrTarget * riskPips * pipSize;
  const opposingLevel = long
    ? levels.filter((l) => l.kind === 'resistance' && l.price > entry).sort((a, b) => a.price - b.price)[0] ?? null
    : levels.filter((l) => l.kind === 'support' && l.price < entry).sort((a, b) => b.price - a.price)[0] ?? null;
  if (opposingLevel) {
    const clears = long ? takeProfit < opposingLevel.price - buffer : takeProfit > opposingLevel.price + buffer;
    if (!clears) {
      return fail(
        `${rrTarget}R target ${takeProfit.toFixed(5)} runs into ${opposingLevel.kind} ${opposingLevel.price.toFixed(5)} (${opposingLevel.touches} touches) — no room for 1:${rrTarget} before the level`,
        { entryLevel, invalidatingLevel, opposingLevel, stopLoss, riskPips, takeProfit },
      );
    }
  }

  return { blocked: null, stopLoss, riskPips, takeProfit, entryLevel, invalidatingLevel, opposingLevel, levels };
}

// ---------------------------------------------------------------------------
// 1. Trade management
// ---------------------------------------------------------------------------

export interface ManagedPosition {
  side: Side;
  entry: number;
  stopLoss: number;
  takeProfit: number;
  riskPips: number;
  pipSize: number;
  /** Best favourable extreme since entry (highest high for BUY, lowest low for SELL). */
  bestFavourable: number;
}

export type ManagementAction =
  | { type: 'hold' }
  | { type: 'moveStop'; stopLoss: number; reason: string }
  | { type: 'close'; reason: 'trendFlip' | 'newsClose'; detail: string };

/**
 * Decide what to do with an open position right now. Close decisions win
 * over stop moves. Stops only ever tighten, never widen, and a trailing
 * stop is never moved to a level worse than breakeven. `bestFavourable`
 * must already include the latest closed bar (the caller tracks it).
 */
export function manageOpenPosition(args: {
  position: ManagedPosition;
  symbol: string;
  now: number;
  h1?: Bar[];
  h4?: Bar[];
  d1?: Bar[];
  events?: CalendarEventLike[];
  /** False when the calendar feed was unavailable: the news close is skipped rather than guessed. */
  eventsKnown: boolean;
  options: IntelligenceOptions;
}): ManagementAction {
  const { position: pos, symbol, now, h1, h4, d1, events, eventsKnown, options } = args;
  const dir = pos.side === 'BUY' ? 1 : -1;
  const riskPrice = pos.riskPips * pos.pipSize;

  // Close first: an imminent high-impact blackout for either currency.
  if (options.closeBeforeBlackout && eventsKnown) {
    const imminent = imminentBlackoutLocal(symbol, events ?? [], now, 30);
    if (imminent) {
      return { type: 'close', reason: 'newsClose', detail: `high-impact ${imminent.title ?? 'event'} for ${symbol} starts within 30 minutes — closing before the news` };
    }
  }

  // Close: H4 AND D1 both flipped against the position (H1 alone is noise).
  // Same hard rule as entries: never stay counter-trend — once the higher
  // timeframes both point against an open position, the trend has flipped
  // and the position closes early instead of riding it down.
  if (options.closeOnTrendFlip) {
    const dirNow = htfDirection({ h1, h4, d1 }, pos.side);
    const h4Against = dirNow.scored.includes('H4') && dirNow.h4 === 'against';
    const d1Against = dirNow.scored.includes('D1') && dirNow.d1 === 'against';
    if (h4Against && d1Against) {
      return { type: 'close', reason: 'trendFlip', detail: 'trend flipped against the position — H4 and D1 now counter-trend (buy only in an uptrend, sell only in a downtrend); thesis broken, closing early' };
    }
  }

  // Stop moves: favourable move in R multiples of the original risk.
  // (Epsilon on the comparisons: 1.5R of integer pips can land a hair
  // below 1.5 in floating point, e.g. 1.4999999999999998.)
  const EPS = 1e-9;
  const favourableR = ((pos.bestFavourable - pos.entry) * dir) / riskPrice;
  if (favourableR >= options.trailAtR - EPS) {
    const candidate = pos.bestFavourable - dir * options.trailDistancePips * pos.pipSize;
    const tightens = pos.side === 'BUY' ? candidate > pos.stopLoss : candidate < pos.stopLoss;
    const notWorseThanBreakeven = pos.side === 'BUY' ? candidate >= pos.entry : candidate <= pos.entry;
    if (tightens && notWorseThanBreakeven) {
      return { type: 'moveStop', stopLoss: candidate, reason: `trailing stop: ${favourableR.toFixed(2)}R in favour, stop moved to ${options.trailDistancePips}p behind the best extreme` };
    }
  }
  if (favourableR >= options.breakevenAtR - EPS) {
    const worseThanEntry = pos.side === 'BUY' ? pos.stopLoss < pos.entry : pos.stopLoss > pos.entry;
    if (worseThanEntry) {
      return { type: 'moveStop', stopLoss: pos.entry, reason: `breakeven: ${favourableR.toFixed(2)}R in favour, stop moved to entry` };
    }
  }
  return { type: 'hold' };
}
