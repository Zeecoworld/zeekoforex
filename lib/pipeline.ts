/**
 * The research pipeline, in one place (pure functions, no I/O, safe to import from the browser AND the server):
 *
 *   1 RULES (one of 3 strategies) -> 2 BACKTEST on unseen data (once) -> 3 DEMO trade -> 4 trade SMALL live
 *
 * Isaac (2026-12-17) replaced Model A/B (v1-v3 all failed) with exactly
 * TWO well-known intraday strategies, keep it simpler:
 *   - london_breakout: London session opening-range breakout with retest
 *   - range_mean_reversion: Bollinger(20,2)+RSI extreme, ADX<20 only
 * A third was added 2026-12-23 at his request (trend-pullback
 * continuation) so discovery could search it:
 *   - trend_pullback: EMA trend aligned on D1+H4, pullback to the H1
 *     EMA, M15 confirmation close back in trend direction
 * London breakout is DEAD (failed every backtest and discovery run) and
 * must never be revived or tweaked; it stays selectable only so its
 * spent rule sets still resolve.
 * Both fit Lagos 09:00-21:00, flat by 21:00, one trade/pair/day, RR>=1:2.
 * Donchian/Turtle is deliberately NOT used: multi-day holding conflicts
 * with the no-overnight mandate. Well-known != profitable (the old
 * breakout/mean-reversion studies said NO EDGE on 2026-12-11); each
 * strategy+pair rule set is frozen, backtested once, judged pooled per
 * strategy across 5 pairs, and killed on FAIL — never tweaked to pass.
 * Old Model A/B rule sets remain only as clearable spent history.
 */
import type { Timeframe } from '../types/trading';
import { validateStrategyParams, type StrategyParams } from '../netlify/lib/two-strategies';
import {
  describeIntelligenceOptions,
  intelligenceFromParameters as readIntelligence,
  validateIntelligenceOptions,
  type IntelligenceOptions,
} from '../netlify/lib/intelligence';

export { describeIntelligenceOptions, type IntelligenceOptions };

export const MANDATE_SYMBOLS: string[] = ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF', 'NZDUSD'];
export const STUDY_HOLDOUT_DAYS = 180;

export interface Check { label: string; ok: boolean; detail: string; }

export const MIN_REASON_CHARS = 40;

export type StrategyId = 'london_breakout' | 'range_mean_reversion' | 'trend_pullback';
export const STRATEGIES: Array<{ id: StrategyId; label: string; short: string }> = [
  { id: 'london_breakout', label: 'London session range breakout (retest)', short: 'London breakout' },
  { id: 'range_mean_reversion', label: 'Range mean reversion (Bollinger + RSI, ADX<20)', short: 'Mean reversion' },
  { id: 'trend_pullback', label: 'Trend-pullback continuation (EMA trend + pullback + M15 confirmation)', short: 'Trend pullback' },
];
export const strategyLabel = (id: string | null | undefined): string =>
  STRATEGIES.find((x) => x.id === id)?.label ?? (id === 'model_ab' ? 'Model A/B (retired)' : String(id ?? 'unknown'));

/**
 * Backtest history requested from the broker. 3 years of M15 is ~75k bars
 * (~150 chunked requests; the background function has a 12-minute budget
 * and fetchHistory throttles to the cTrader rate limit, so this is a few
 * minutes, not a timeout risk). Isaac chose 3 years on 2026-12-18: 5 years
 * made each backtest slow and fragile, and 3 years is enough trades to
 * judge. If the broker returns less, the result reports the actual bar
 * count/from/to — 3 years is requested, never silently claimed. Minimum
 * bars stays 20k so a shorter broker history still judges honestly
 * instead of erroring.
 */
export const MANDATE_BACKTEST_YEARS = 3;
export const MANDATE_BACKTEST_MIN_BARS = 20_000;

/**
 * Frozen engine parameters stored with a rule set. Server-built only.
 * `params` is the optional discovery payload: when present it must pass
 * validateStrategyParams (ranges, RR >= 2), and the backtest + live scan
 * then run those exact parameters. Absent = defaults (manual rules).
 * The stored `params` are always the FULL merged set, never a partial
 * diff, so a rule set is self-describing.
 *
 * `intelligence` is the optional upgrade payload (netlify/lib/intelligence):
 * when present it must pass validateIntelligenceOptions, and the rule set
 * is stored with `intelligence: <validated options>`. Absent = plain
 * fixed-SL/TP rules. An intelligence rule set is a NEW version: it gets
 * its own one-shot backtest, and a fixed version's PASS never applies to
 * it (and vice versa).
 */
export function mandateRuleParameters(strategy: StrategyId, params?: unknown, intelligence?: unknown): Record<string, unknown> {
  const base: Record<string, unknown> = { mode: 'two_strategy', strategy, backtestYears: MANDATE_BACKTEST_YEARS };
  if (params !== undefined) {
    const checked = validateStrategyParams(params);
    if (!checked.ok) {
      // Narrowed explicitly: the bare `tsc` selftest compile runs without
      // strict mode, which does not narrow this discriminated union.
      const reason = (checked as { error: string }).error;
      throw new Error(`Invalid strategy parameters: ${reason}`);
    }
    base.params = checked.params as unknown as Record<string, unknown>;
  }
  if (intelligence !== undefined) {
    const checkedIntel = validateIntelligenceOptions(intelligence);
    if (!checkedIntel.ok) {
      const reason = (checkedIntel as { error: string }).error;
      throw new Error(`Invalid intelligence options: ${reason}`);
    }
    base.intelligence = checkedIntel.options as unknown as Record<string, unknown>;
  }
  return base;
}

/** Intelligence options stored on a rule set, or null for plain fixed-SL/TP rules. */
export function intelligenceFromParameters(parameters: unknown): IntelligenceOptions | null {
  return readIntelligence(parameters);
}

/** Human-readable one-liner for a rule set's parameters (defaults omitted). */
export function describeStrategyParams(params: StrategyParams): string {
  return JSON.stringify(params);
}

/** Strategy a rule set was frozen with; null for retired Model A/B rows. */
export function strategyOfParameters(parameters: unknown): StrategyId | null {
  if (!parameters || typeof parameters !== 'object') return null;
  const p = parameters as { mode?: unknown; strategy?: unknown };
  if (p.mode !== 'two_strategy') return null;
  return p.strategy === 'london_breakout' || p.strategy === 'range_mean_reversion' || p.strategy === 'trend_pullback' ? p.strategy : null;
}

export function isLegacyModelAb(parameters: unknown, hypothesis?: string | null): boolean {
  return hypothesis === 'model_ab' || (!!parameters && typeof parameters === 'object' && (parameters as {mode?:unknown}).mode === 'model_ab');
}

/**
 * Rule sets are VERSIONED per (strategy, pair). A backtested version is
 * spent; writing rules again for the same strategy+pair creates the next
 * version. Database assigns the version (20261217000003 trigger).
 */
export function nextMandateVersion(existingVersions: Array<number | null | undefined>): number {
  const valid = existingVersions.filter((v): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1);
  return valid.length ? Math.max(...valid) + 1 : 1;
}

export function mandateVersionOf(row: { version?: number | null }): number {
  return typeof row.version === 'number' && Number.isInteger(row.version) && row.version >= 1 ? row.version : 1;
}

/** Only a SPENT FAIL version with no strategy may be cleared/archived. */
export function isClearableSpentRuleSet(input: {
  archivedAt?: string | null;
  verdict?: string | null;
  hasSpentBacktest: boolean;
  hasStrategy: boolean;
}): boolean {
  return !input.archivedAt && input.hasSpentBacktest && input.verdict === 'FAIL' && !input.hasStrategy;
}

export function validateMandateRuleSetInput(input: {
  symbol?: unknown;
  strategy?: unknown;
  reason?: unknown;
}): { ok: true; symbol: string; strategy: StrategyId; reason: string } | { ok: false; error: string } {
  const symbol = typeof input.symbol === 'string' ? input.symbol.toUpperCase().replace(/[^A-Z]/g, '') : '';
  if (!MANDATE_SYMBOLS.includes(symbol)) {
    return { ok: false, error: `${symbol || '(blank)'} is not one of the 7 mandate majors (${MANDATE_SYMBOLS.join(', ')}).` };
  }
  const strategy = input.strategy === 'london_breakout' || input.strategy === 'range_mean_reversion' || input.strategy === 'trend_pullback' ? input.strategy : null;
  if (!strategy) return { ok: false, error: 'Choose one of the 3 strategies: London breakout, range mean reversion, or trend pullback.' };
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (reason.length < MIN_REASON_CHARS) {
    return { ok: false, error: `Explain WHY ${strategyLabel(strategy)} should work on ${symbol} (at least ${MIN_REASON_CHARS} characters).` };
  }
  if (reason.length > 1000) return { ok: false, error: 'Keep the reason under 1000 characters.' };
  return { ok: true, symbol, strategy, reason };
}

// ---------------------------------------------------------------------
// 3 -> 4. Demo must earn live
// ---------------------------------------------------------------------
export const DEMO_MIN_TRADES = 30;
export const DEMO_MIN_DAYS = 28;
export const DEMO_MIN_PROFIT_FACTOR = 1.1; // a little below the backtest bar: demo samples are small and noisy

export interface DemoTrade {
  pnl: number | null;
  status: string;
  opened_at: string | null;
  closed_at: string | null;
}

export interface DemoClearance {
  cleared: boolean;
  checks: Check[];
  closedTrades: number;
  netPnl: number;
  profitFactor: number | null;
  daysOnDemo: number;
}

/** Judges a strategy's DEMO trades (closed ones only). Live orders stay blocked until every check is ok. */
export function evaluateDemoClearance(trades: DemoTrade[], now: Date): DemoClearance {
  const closed = trades.filter((x) => x.status === 'closed' && x.pnl !== null);
  const wins = closed.filter((x) => (x.pnl as number) > 0).reduce((s, x) => s + (x.pnl as number), 0);
  const losses = Math.abs(closed.filter((x) => (x.pnl as number) <= 0).reduce((s, x) => s + (x.pnl as number), 0));
  const net = wins - losses;
  const pf = losses > 0 ? Math.round((wins / losses) * 100) / 100 : wins > 0 ? null : 0;

  const starts = trades.map((x) => (x.opened_at ? Date.parse(x.opened_at) : Number.NaN)).filter((n) => !Number.isNaN(n));
  const days = starts.length ? Math.floor((now.getTime() - Math.min(...starts)) / 86_400_000) : 0;

  const checks: Check[] = [
    { label: `${DEMO_MIN_TRADES}+ closed demo trades`, ok: closed.length >= DEMO_MIN_TRADES, detail: `${closed.length} so far` },
    { label: `${DEMO_MIN_DAYS}+ days on demo`, ok: days >= DEMO_MIN_DAYS, detail: `${days} days` },
    { label: 'Net profit on demo', ok: net > 0, detail: `${Math.round(net * 100) / 100}` },
    {
      label: `Demo profit factor ${DEMO_MIN_PROFIT_FACTOR} or better`,
      ok: closed.length > 0 && (pf === null || pf >= DEMO_MIN_PROFIT_FACTOR),
      detail: pf === null && wins > 0 ? 'no losing trades yet' : `PF ${pf ?? '—'}`,
    },
  ];
  return { cleared: checks.every((c) => c.ok), checks, closedTrades: closed.length, netPnl: Math.round(net * 100) / 100, profitFactor: pf, daysOnDemo: days };
}

/** Timeframe of a rule set (both strategies run on M15 bars, H1 resampled up). */
export const MANDATE_TIMEFRAME: Timeframe = 'M15';

// ---------------------------------------------------------------------
// Pooled 5-pair verdict PER STRATEGY
//
// Each strategy is judged pooled across the 5 spread-READY pairs on the
// latest version of that strategy+pair. Anything short of 5/5 done is
// INCOMPLETE, never a pass. Honest limits: five separate per-pair
// simulations, each with its own USD 10 cap; pooling aggregates stored
// metrics (PF exact from gross win/loss), not a joint portfolio sim.
// Pooled PASS is a judgement aid; demo strategy still needs per-pair PASS.
// ---------------------------------------------------------------------

/** The 5 pairs judged pooled (the spread-READY five; USDCHF/NZDUSD were
 *  still collecting readings, and no pair is dropped for losing). */
export const POOLED_SYMBOLS: string[] = ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD'];

export const POOLED_GATE = {
  minTrades: 30,
  minExpectancyR: 0.1,
  minProfitFactor: 1.2,
  /** Worst per-pair streak loss must stay strictly inside the cap (== USD 10 hits the floor). */
  capUsd: 10,
  minBreadthPairsNetNonNegative: 3,
} as const;

/** Stored headline metrics of one pair's mandate backtest (subset of MandateMetrics). */
export interface PooledPairMetrics {
  trades: number;
  expectancyR: number;
  profitFactor: number | null;
  netUsd: number;
  grossWinUsd?: number;
  grossLossUsd?: number;
  longestLossStreak: number;
  streakLossUsd: number;
}

export type PooledEntryStatus = 'missing' | 'awaiting-strategy' | 'pending-backtest' | 'done';

export interface PooledEntry {
  symbol: string;
  /** Latest rule-set version for the pair, if any exists. */
  version: number | null;
  /** Strategy that latest version belongs to. */
  strategy: StrategyId | null;
  status: PooledEntryStatus;
  metrics?: PooledPairMetrics;
  lossCapHalted?: boolean;
}

export interface PooledVerdict {
  complete: boolean;
  /** Only meaningful when complete; incomplete is never a pass. */
  pass: boolean;
  doneCount: number;
  totalTrades: number;
  /** Trade-weighted mean expectancy, R. Null until at least one done pair. */
  expectancyR: number | null;
  /** Exact from stored gross sums; null if unavailable / no losses. */
  profitFactor: number | null;
  netUsd: number;
  worstStreakLossUsd: number | null;
  worstStreakSymbol: string | null;
  breadthPairsNetNonNegative: number;
  anyLossCapHalted: boolean;
  checks: Check[];
}

const roundPooled = (n: number, dp = 4): number => {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
};

export function evaluatePooledVerdict(entries: PooledEntry[]): PooledVerdict {
  const bySymbol = new Map(entries.map((e) => [e.symbol, e]));
  const rows = POOLED_SYMBOLS.map(
    (symbol): PooledEntry => bySymbol.get(symbol) ?? { symbol, version: null, strategy: null, status: 'missing' },
  );
  const done = rows.filter((r) => r.status === 'done' && r.metrics);
  const complete = done.length === POOLED_SYMBOLS.length;
  const totalTrades = done.reduce((sum, r) => sum + (r.metrics as PooledPairMetrics).trades, 0);
  const expectancyR = totalTrades > 0
    ? roundPooled(done.reduce((sum, r) => sum + (r.metrics as PooledPairMetrics).expectancyR * (r.metrics as PooledPairMetrics).trades, 0) / totalTrades)
    : null;
  const grossKnown = done.length > 0 && done.every(
    (r) => typeof (r.metrics as PooledPairMetrics).grossWinUsd === 'number' && typeof (r.metrics as PooledPairMetrics).grossLossUsd === 'number',
  );
  const grossWin = grossKnown ? done.reduce((sum, r) => sum + ((r.metrics as PooledPairMetrics).grossWinUsd as number), 0) : 0;
  const grossLoss = grossKnown ? done.reduce((sum, r) => sum + ((r.metrics as PooledPairMetrics).grossLossUsd as number), 0) : 0;
  const profitFactor = grossKnown && grossLoss > 0 ? roundPooled(grossWin / grossLoss) : null;
  const netUsd = roundPooled(done.reduce((sum, r) => sum + (r.metrics as PooledPairMetrics).netUsd, 0), 2);
  let worstStreakLossUsd: number | null = null;
  let worstStreakSymbol: string | null = null;
  for (const r of done) {
    const loss = (r.metrics as PooledPairMetrics).streakLossUsd;
    if (worstStreakLossUsd === null || loss > worstStreakLossUsd) {
      worstStreakLossUsd = loss;
      worstStreakSymbol = r.symbol;
    }
  }
  const breadth = done.filter((r) => (r.metrics as PooledPairMetrics).netUsd >= 0).length;
  const anyLossCapHalted = done.some((r) => r.lossCapHalted === true);
  const g = POOLED_GATE;
  const checks: Check[] = [
    {
      label: `All 5 pairs backtested for this strategy (${done.length}/5)`,
      ok: complete,
      detail: complete ? 'complete' : 'INCOMPLETE — pooled verdict needs all 5 latest versions of this strategy done; no pass on a partial set',
    },
    { label: `Pooled trades >= ${g.minTrades}`, ok: totalTrades >= g.minTrades, detail: `${totalTrades} trades` },
    {
      label: `Pooled expectancy >= ${g.minExpectancyR}R`,
      ok: expectancyR !== null && expectancyR >= g.minExpectancyR,
      detail: expectancyR === null ? 'no done pairs yet' : `${expectancyR}R trade-weighted`,
    },
    {
      label: `Pooled profit factor >= ${g.minProfitFactor}`,
      ok: profitFactor !== null && profitFactor >= g.minProfitFactor,
      detail: !grossKnown
        ? 'stored gross win/loss unavailable for a done pair — PF not estimated'
        : profitFactor === null
          ? 'no losing trades in done pairs'
          : `${profitFactor} (exact from stored gross win/loss)`,
    },
    { label: 'Pooled net > USD 0 after costs', ok: done.length > 0 && netUsd > 0, detail: `USD ${netUsd}` },
    {
      label: 'No pair hit the USD 10 loss-cap halt',
      ok: done.length > 0 && !anyLossCapHalted,
      detail: anyLossCapHalted ? 'at least one pair halted at the floor' : 'no halt in done pairs',
    },
    {
      label: `Worst streak loss strictly inside USD ${g.capUsd} cap`,
      ok: worstStreakLossUsd !== null && worstStreakLossUsd < g.capUsd,
      detail: worstStreakLossUsd === null ? 'no done pairs yet' : `USD ${worstStreakLossUsd} (${worstStreakSymbol})`,
    },
    {
      label: `Breadth: at least ${g.minBreadthPairsNetNonNegative}/5 pairs net >= 0`,
      ok: breadth >= g.minBreadthPairsNetNonNegative,
      detail: `${breadth}/${done.length} done pairs net >= 0`,
    },
  ];
  return {
    complete,
    pass: complete && checks.every((c) => c.ok),
    doneCount: done.length,
    totalTrades,
    expectancyR,
    profitFactor,
    netUsd,
    worstStreakLossUsd,
    worstStreakSymbol,
    breadthPairsNetNonNegative: breadth,
    anyLossCapHalted,
    checks,
  };
}
