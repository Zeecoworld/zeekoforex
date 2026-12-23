/**
 * Mandate backtester: judges ONE of the 3 strategies (two-strategies.ts)
 * by replaying it over PAST M15 trendbars under the mandate constraints.
 * A pass means "earned a forward test", never "will make USD 50/day".
 *
 * Simulation rules (conservative where a choice exists):
 * - Scans every 15 minutes inside weekdays 09:00-21:00 Africa/Lagos only;
 *   no new entries inside a 30-minute high-impact news blackout.
 * - Market entries fill at the NEXT M15 bar's open, adversely adjusted by
 *   spread + slippage. No pending orders in either strategy.
 * - One trade per pair per Lagos day; max 3 open overall (1 per pair).
 * - Stop-before-target when one bar touches both. Flat by 21:00 Lagos
 *   EVERY day (sessionClose), so no overnight/weekend holding.
 * - Daily profit lock USD 50; hard loss cap: no new entries once
 *   cumulative net <= -USD 10, unless disabled.
 * - Costs: spread + slippage on entry, slippage on stop/session exits,
 *   commission per lot on the size implied by riskUsd.
 * - Holdout: most recent `holdoutDays` reported separately, EXCLUDED
 *   from headline metrics.
 * - Guardrails (mandate.ts): spread vs measured p90, 2-loss daily pause,
 *   1 USD-long + 1 USD-short, USD 10 intraday drawdown pause. Skips are
 *   counted in `guardrailSkips`; per-gate strategy diagnostics say why
 *   setups did or did not fire.
 * - Intelligence upgrade (when `intelligence.enabled`): the entry gate also
 *   needs HTF direction alignment + quality >= minQualityScore (skips in
 *   `intelligenceSkips`), and open positions are managed bar by bar —
 *   breakeven at 1R, trailing from 1.5R, early close on HTF trend flip
 *   (exits in `managementExits`). The news close is NOT modelled here: no
 *   historical calendar feed exists, the same documented limit as the
 *   entry blackout. The live scan does close before news, so a live
 *   intelligence run can exit earlier than this backtest shows — that only
 *   ever reduces exposure, never adds it.
 */
import type { Bar } from './bars';
import {
  MAX_CONSECUTIVE_LOSSES_PER_DAY,
  MAX_INTRADAY_DRAWDOWN_USD,
  MAX_OPEN_POSITIONS,
  MAX_PENDING_ORDERS,
  MAX_RISK_PER_TRADE_USD,
  MAX_TOTAL_EXPOSURES,
  streakAwareRiskUsd,
  usdDirectionFor,
} from './mandate';
import {
  blackoutForLocal,
  emptyStrategyDiagnostics,
  evaluateStrategy,
  isTradingWindowLocal,
  lagosDayKey,
  lagosParts,
  lagosTimeOnDayOf,
  type CalendarEventLike,
  type Side,
  type StrategyBars,
  type StrategyDiagnostics,
  type StrategyId,
  type StrategyParams,
  type StrategySignal,
} from './two-strategies';
import {
  describeIntelligenceOptions,
  manageOpenPosition,
  type IntelligenceOptions,
} from './intelligence';

export type BacktestTimeframe = 'M15' | 'H1' | 'H4' | 'D1';
export const TIMEFRAME_MS: Record<BacktestTimeframe, number> = {
  M15: 900_000,
  H1: 3_600_000,
  H4: 14_400_000,
  D1: 86_400_000,
};

/** Default pip size for a symbol (JPY pairs 0.01, other majors 0.0001). Override per symbol if needed. */
export function pipSizeFor(symbol: string): number {
  return symbol.toUpperCase().includes('JPY') ? 0.01 : 0.0001;
}

// ---------------------------------------------------------------------------
// Past-data adapters
// ---------------------------------------------------------------------------

/** Source of historical trendbars. `from`/`to` are epoch ms; bars oldest first. */
export interface TrendbarSource {
  getTrendbars(symbol: string, timeframe: BacktestTimeframe, from: number, to: number): Promise<Bar[]>;
}

/** In-memory fixture source (tests, cached downloads, CSV imports already parsed). */
export class FixtureTrendbarSource implements TrendbarSource {
  constructor(private readonly data: Record<string, Partial<Record<BacktestTimeframe, Bar[]>>>) {}

  async getTrendbars(symbol: string, timeframe: BacktestTimeframe, from: number, to: number): Promise<Bar[]> {
    const bars = this.data[symbol]?.[timeframe] ?? [];
    return bars.filter((b) => b.time >= from && b.time <= to).sort((a, b) => a.time - b.time).map((b) => ({ ...b }));
  }
}

/** Structural subset of the cTrader client (netlify/lib/ctrader.ts `CTraderClient`). */
export interface CTraderTrendbarClient {
  getTrendbars(symbolId: number, period: number, fromTimestamp: number, toTimestamp: number): Promise<Bar[]>;
}

/** ProtoOATrendbarPeriod values; mirrors BAR_PERIOD in ctrader.ts. */
export const CTRADER_PERIOD: Record<BacktestTimeframe, number> = { M15: 7, H1: 9, H4: 10, D1: 12 };

/**
 * Adapter over a cTrader client-like object. `symbolIds` maps symbol name -> cTrader
 * symbolId for the account (ids differ per broker/account, so they are injected, not
 * hard-coded). Fetch enough history: >= 200 D1 bars (~1 year) for the EMA200 check,
 * plus the period actually being judged, plus holdout.
 */
export class CTraderTrendbarSource implements TrendbarSource {
  constructor(
    private readonly client: CTraderTrendbarClient,
    private readonly symbolIds: Record<string, number>,
    private readonly periodMap: Record<BacktestTimeframe, number> = CTRADER_PERIOD,
  ) {}

  async getTrendbars(symbol: string, timeframe: BacktestTimeframe, from: number, to: number): Promise<Bar[]> {
    const symbolId = this.symbolIds[symbol] ?? this.symbolIds[symbol.toUpperCase()];
    if (symbolId == null) throw new Error(`CTraderTrendbarSource: no symbolId mapped for ${symbol}`);
    const bars = await this.client.getTrendbars(symbolId, this.periodMap[timeframe], from, to);
    return [...bars].sort((a, b) => a.time - b.time);
  }
}

/** Fetch past M15+H1 bars for one symbol from any TrendbarSource. */
export async function fetchPastData(
  source: TrendbarSource,
  symbol: string,
  from: number,
  to: number,
): Promise<{ symbol: string; barsByTf: StrategyBars }> {
  const [m15, h1] = await Promise.all([
    source.getTrendbars(symbol, 'M15', from, to),
    source.getTrendbars(symbol, 'H1', from, to),
  ]);
  return { symbol, barsByTf: { m15, h1 } };
}

// ---------------------------------------------------------------------------
// Resampling
// ---------------------------------------------------------------------------

/**
 * Resample M15 bars up to H1/H4/D1 (UTC buckets; cTrader D1 opens 00:00 UTC).
 * The final, still-forming bucket is included — the simulator only ever feeds
 * bars whose close time has passed, so it cannot leak.
 */
export function resampleBars(m15: Bar[], timeframe: Exclude<BacktestTimeframe, 'M15'>): Bar[] {
  const bucketMs = TIMEFRAME_MS[timeframe];
  const out: Bar[] = [];
  for (const b of [...m15].sort((a, c) => a.time - c.time)) {
    const bucket = Math.floor(b.time / bucketMs) * bucketMs;
    const last = out[out.length - 1];
    if (!last || last.time !== bucket) {
      out.push({ time: bucket, open: b.open, high: b.high, low: b.low, close: b.close });
    } else {
      last.high = Math.max(last.high, b.high);
      last.low = Math.min(last.low, b.low);
      last.close = b.close;
    }
  }
  return out;
}

export function resampleM15(m15: Bar[]): StrategyBars {
  return { m15, h1: resampleBars(m15, 'H1') };
}
/** Back-compat alias for older stored shapes. */
export type MultiTfBars = StrategyBars;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type FillModel =
  | { type: 'tradeThrough'; bufferPips?: number }
  | { type: 'probabilistic'; seed?: number; touchFillProbability?: number; bufferPips?: number };

export interface SymbolInput {
  symbol: string;
  barsByTf?: StrategyBars;
  /** Alternative to barsByTf: M15 bars only, higher timeframes resampled. */
  m15Bars?: Bar[];
  pipSize?: number;
  /** USD value of 1 pip for 1.0 lot. Default 10 (approx. for USD-quoted majors). */
  pipValuePerLotUsd?: number;
  events?: CalendarEventLike[];
}

export interface MandateBacktestOptions {
  spreadPips?: number; // default 1
  /**
   * Measured p90 spread (pips) for the pair: the spread guard refuses every
   * entry when spreadPips is wider than this. Unset = guard off (legacy
   * callers); the UI always sets it to the rule set's measured spread.
   */
  spreadP90ThresholdPips?: number;
  /** Daily loss-streak pause. Default mandate MAX_CONSECUTIVE_LOSSES_PER_DAY (2). */
  maxConsecutiveLossesPerDay?: number;
  /** Intraday drawdown pause, USD from the day's open equity. Default mandate MAX_INTRADAY_DRAWDOWN_USD (10). */
  maxIntradayDrawdownUsd?: number;
  slippagePips?: number; // default 0.2
  /** Round-turn commission per 1.0 lot, USD. Default 0 (set e.g. 7 for raw-spread accounts). */
  commissionUsdPerLot?: number;
  riskUsd?: number; // default mandate MAX_RISK_PER_TRADE_USD (USD 2 since 2026-12-17, Option 1)
  events?: CalendarEventLike[];
  holdoutDays?: number; // default 0
  fillModel?: FillModel; // default tradeThrough, buffer 1 pip
  lossCapUsd?: number; // default 10
  enforceLossCap?: boolean; // default true
  dailyProfitLockUsd?: number | null; // default 50; null disables
  maxOpenPositions?: number; // default mandate MAX_OPEN_POSITIONS (3)
  maxPendingOrders?: number; // default mandate MAX_PENDING_ORDERS (2)
  /** Open + pending combined. Default mandate MAX_TOTAL_EXPOSURES (3). */
  maxTotalExposures?: number;
  /**
   * Streak-aware risk (mandate.ts streakAwareRiskUsd): after a losing trade
   * today the next trade risks half (USD 2 -> USD 1). Default true — the
   * live scan sizes the same way, so the backtest must model it. Set false
   * only to A/B-test the cost/benefit of the reduction.
   */
  streakAwareRisk?: boolean;
  scanEveryMinutes?: number; // default 15 (M15 cadence; retest/H1-close bars are not missed)
  /** Which of the 3 strategies to judge. Default london_breakout. */
  strategy?: StrategyId;
  /**
   * Tunable strategy parameters (discovery). Absent = defaults, i.e. the
   * frozen manual rules. A rule set's stored params (if any) are passed
   * here by backtest-background, so the backtest judges the exact rules
   * that would trade.
   */
  strategyParams?: Partial<StrategyParams>;
  /**
   * Intelligence upgrade (netlify/lib/intelligence.ts). Absent or
   * `enabled: false` = plain fixed-SL/TP rules. When enabled, the entry
   * gate (direction + quality) and the position management (breakeven /
   * trailing / trend-flip close) are modelled in this simulation, so the
   * verdict judges the intelligence version — never the fixed version.
   */
  intelligence?: IntelligenceOptions;
  /** Honest caveats attached to the result (e.g. news blackout not modelled). */
  notes?: string[];
}

export type MandateBacktestInput = MandateBacktestOptions &
  ({ symbols: SymbolInput[] } | (SymbolInput & { symbols?: undefined }));

export interface BacktestTradeRecord {
  symbol: string;
  strategy: StrategyId;
  side: Side;
  entryTime: number;
  exitTime: number;
  entry: number;
  exit: number;
  stopLoss: number;
  takeProfit: number;
  riskPips: number;
  pnlPips: number;
  /** Net R multiple after all costs (netUsd / riskUsd). */
  rMultiple: number;
  grossUsd: number;
  commissionUsd: number;
  netUsd: number;
  exitReason: 'takeProfit' | 'stopLoss' | 'sessionClose' | 'weekend' | 'endOfData' | 'breakevenStop' | 'trailingStop' | 'trendFlip' | 'newsClose';
  zoneKind: string;
  reason: string;
  holdout: boolean;
}

export interface StreakSurvival {
  streak: number;
  /** streak x riskUsd: worst-case loss of that streak starting from the baseline. */
  streakLossUsd: number;
  capUsd: number;
  /** True only if the streak loss stays strictly inside the cap (== cap hits the floor). */
  survives: boolean;
}

export interface MandateMetrics {
  trades: number;
  wins: number;
  losses: number;
  /** Fraction 0..1. */
  winRate: number;
  winRatePct: number;
  expectancyR: number;
  profitFactor: number | null;
  netUsd: number;
  grossWinUsd: number;
  grossLossUsd: number;
  maxDrawdownUsd: number;
  longestLossStreak: number;
  streakSurvival: StreakSurvival;
}

export interface Verdict {
  pass: boolean;
  reasons: string[];
}

export interface MandateBacktestResult {
  /** Headline = development period (holdout excluded). */
  metrics: MandateMetrics;
  holdout: MandateMetrics | null;
  holdoutDays: number;
  all: MandateMetrics;
  strategy: StrategyId;
  perStrategy: Record<StrategyId, MandateMetrics>;
  /** Legacy stored results only (Model A/B era); new runs omit these. */
  perModel?: Record<'A' | 'B', MandateMetrics>;
  perPair: Record<string, MandateMetrics>;
  trades: BacktestTradeRecord[];
  pendingPlaced: number;
  pendingFilled: number;
  pendingExpiredUnfilled: number;
  pendingAtEnd: number;
  marketSkipped: number;
  scans: number;
  /** Epoch ms when the loss cap halted new entries, if it did. */
  lossCapHaltedAt: number | null;
  /** Safety-first guardrails: entries skipped by each guardrail (see header). */
  guardrailSkips: { spread: number; lossStreak: number; usdDirection: number; drawdown: number };
  /** True when the assumed spread was wider than the measured p90 threshold, so no entry was ever allowed. */
  spreadGuardBlocked: boolean;
  /** Per-gate diagnostics for the judged strategy. */
  strategyDiagnostics: StrategyDiagnostics;
  /** Intelligence upgrade: entries skipped by the HTF direction / quality gate. Zero when the upgrade is off. */
  intelligenceSkips: { direction: number; quality: number };
  /** Intelligence upgrade: exits caused by position management. Zero when the upgrade is off. */
  managementExits: { breakeven: number; trailing: number; trendFlip: number; newsClose: number };
  /** Legacy stored results only. */
  modelADiagnostics?: Record<string, number>;
  modelBDiagnostics?: Record<string, number>;
  /** Honest caveats about what the simulation did NOT model. */
  notes: string[];
  verdict: { worthDemo: Verdict; worthLiveForward: Verdict };
}

/**
 * Verdict thresholds. Deliberately modest for demo (demo IS the forward test) and
 * strict for live. Note the structural tension they expose: at USD 2 risk, a 4-loss
 * streak costs USD 8 (survives the USD 10 cap) but a 5-loss streak costs USD 10
 * (hits the floor exactly — does not survive), so `worthLiveForward` also requires
 * the realised max drawdown to have stayed inside the cap and the longest
 * streak to survive it — in practice that means shorter losing streaks (better
 * entries), a banked-profit cushion, or a bigger cap before live money is
 * sensible. The reasons say which.
 */
export const VERDICT_THRESHOLDS = {
  demo: { minTrades: 30, minExpectancyR: 0.1, minProfitFactor: 1.2 },
  live: {
    minTrades: 100,
    minExpectancyR: 0.2,
    minProfitFactor: 1.4,
    minHoldoutTrades: 20,
    minHoldoutExpectancyR: 0,
    minHoldoutProfitFactor: 1.2,
  },
} as const;

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

const round = (n: number, dp = 4): number => {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
};

export function computeMetrics(
  trades: Pick<BacktestTradeRecord, 'netUsd' | 'rMultiple'>[],
  riskUsd = MAX_RISK_PER_TRADE_USD,
  capUsd = 10,
): MandateMetrics {
  const wins = trades.filter((t) => t.netUsd > 0);
  const losses = trades.filter((t) => t.netUsd <= 0);
  const grossWin = wins.reduce((s, t) => s + t.netUsd, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.netUsd, 0));
  let equity = 0;
  let peak = 0;
  let maxDd = 0;
  let streak = 0;
  let longest = 0;
  // Streak loss is the REALISED loss of the longest losing run (sum of
  // |netUsd| over that run), not longest x a single risk number — with
  // streak-aware risk the per-trade risk varies (USD 2, then USD 1 after a
  // loss), so longest x risk would overstate the damage. At flat USD 2 risk
  // the two agree exactly (4 losses = USD 8, 5 losses = USD 10).
  let streakLoss = 0;
  let longestStreakLoss = 0;
  for (const t of trades) {
    equity += t.netUsd;
    peak = Math.max(peak, equity);
    maxDd = Math.max(maxDd, peak - equity);
    if (t.netUsd <= 0) {
      streak++;
      streakLoss += Math.abs(t.netUsd);
    } else {
      streak = 0;
      streakLoss = 0;
    }
    if (streak > longest || (streak === longest && streakLoss > longestStreakLoss)) {
      longest = streak;
      longestStreakLoss = streakLoss;
    }
  }
  const streakLossUsd = round(longestStreakLoss, 2);
  return {
    trades: trades.length,
    wins: wins.length,
    losses: losses.length,
    winRate: trades.length ? round(wins.length / trades.length) : 0,
    winRatePct: trades.length ? round((wins.length / trades.length) * 100, 1) : 0,
    expectancyR: trades.length ? round(trades.reduce((s, t) => s + t.rMultiple, 0) / trades.length) : 0,
    profitFactor: grossLoss > 0 ? round(grossWin / grossLoss) : null,
    netUsd: round(grossWin - grossLoss, 2),
    grossWinUsd: round(grossWin, 2),
    grossLossUsd: round(grossLoss, 2),
    maxDrawdownUsd: round(maxDd, 2),
    longestLossStreak: longest,
    streakSurvival: { streak: longest, streakLossUsd: round(streakLossUsd, 2), capUsd, survives: streakLossUsd < capUsd },
  };
}

function verdictFor(
  dev: MandateMetrics,
  holdout: MandateMetrics | null,
  perPair: Record<string, MandateMetrics>,
  lossCapHaltedAt: number | null,
  capUsd: number,
): MandateBacktestResult['verdict'] {
  const check = (ok: boolean, label: string) => `${ok ? 'PASS' : 'FAIL'} ${label}`;
  const pf = (m: MandateMetrics) => m.profitFactor ?? Number.POSITIVE_INFINITY;

  const d = VERDICT_THRESHOLDS.demo;
  const demoChecks: [boolean, string][] = [
    [dev.trades >= d.minTrades, `trades ${dev.trades} >= ${d.minTrades}`],
    [dev.expectancyR >= d.minExpectancyR, `expectancy ${dev.expectancyR}R >= ${d.minExpectancyR}R`],
    [pf(dev) >= d.minProfitFactor, `profit factor ${dev.profitFactor ?? 'inf'} >= ${d.minProfitFactor}`],
    [dev.netUsd > 0, `net USD ${dev.netUsd} > 0 after costs`],
    [lossCapHaltedAt === null, lossCapHaltedAt === null ? 'loss cap never halted trading' : 'loss cap halted trading (USD 10 floor reached)'],
  ];
  if (holdout && holdout.trades >= 10) {
    demoChecks.push([holdout.expectancyR > 0, `holdout expectancy ${holdout.expectancyR}R > 0 (${holdout.trades} trades)`]);
  } else {
    demoChecks.push([true, 'holdout too small to judge; demo forward test must supply it']);
  }

  const l = VERDICT_THRESHOLDS.live;
  const pairs = Object.values(perPair).filter((m) => m.trades > 0);
  const pairsPositive = pairs.filter((m) => m.netUsd >= 0).length;
  const liveChecks: [boolean, string][] = [
    [dev.trades >= l.minTrades, `trades ${dev.trades} >= ${l.minTrades}`],
    [dev.expectancyR >= l.minExpectancyR, `expectancy ${dev.expectancyR}R >= ${l.minExpectancyR}R`],
    [pf(dev) >= l.minProfitFactor, `profit factor ${dev.profitFactor ?? 'inf'} >= ${l.minProfitFactor}`],
    [
      holdout !== null && holdout.trades >= l.minHoldoutTrades,
      `holdout trades ${holdout?.trades ?? 0} >= ${l.minHoldoutTrades}`,
    ],
    [
      holdout !== null && holdout.expectancyR > l.minHoldoutExpectancyR && pf(holdout) >= l.minHoldoutProfitFactor,
      `holdout expectancy ${holdout?.expectancyR ?? 'n/a'}R > 0 and PF ${holdout?.profitFactor ?? 'n/a'} >= ${l.minHoldoutProfitFactor}`,
    ],
    [
      dev.maxDrawdownUsd < capUsd && lossCapHaltedAt === null,
      `max drawdown USD ${dev.maxDrawdownUsd} stays inside USD ${capUsd} cap`,
    ],
    [
      dev.streakSurvival.survives,
      `longest loss streak ${dev.streakSurvival.streak} x risk = USD ${dev.streakSurvival.streakLossUsd} vs USD ${capUsd} cap (${dev.streakSurvival.survives ? 'survives' : 'would breach from baseline; lower risk or raise cap before live'})`,
    ],
    [
      pairs.length <= 1 || pairsPositive >= Math.ceil(pairs.length / 2),
      `breadth: ${pairsPositive}/${pairs.length} pairs net >= 0`,
    ],
  ];

  const toVerdict = (checks: [boolean, string][]): Verdict => ({
    pass: checks.every(([ok]) => ok),
    reasons: checks.map(([ok, label]) => check(ok, label)),
  });
  return { worthDemo: toVerdict(demoChecks), worthLiveForward: toVerdict(liveChecks) };
}

// ---------------------------------------------------------------------------
// Simulation
// ---------------------------------------------------------------------------

interface OpenPosition {
  symbol: string;
  strategy: StrategyId;
  side: Side;
  entryTime: number;
  entry: number;
  stopLoss: number;
  takeProfit: number;
  riskPips: number;
  /** USD actually risked on this trade (USD 2, or USD 1 after a loss today when streak-aware). */
  riskUsd: number;
  pipSize: number;
  commissionUsd: number;
  zoneKind: string;
  reason: string;
  /** Best favourable extreme since entry (highest high for BUY, lowest low for SELL) — drives breakeven/trailing. */
  bestFavourable: number;
  /** How the current stop was set: original, moved to breakeven, or trailing. Decides the exit reason when it is hit. */
  stopKind: 'initial' | 'breakeven' | 'trailing';
}


interface SymbolState {
  input: SymbolInput;
  bars: StrategyBars;
  /** H4/D1 resampled from M15 (only used by the intelligence upgrade: HTF direction + trend-flip close). */
  h4: Bar[];
  d1: Bar[];
  pipSize: number;
  events: CalendarEventLike[];
  open: OpenPosition | null;
  queuedMarket: StrategySignal | null;
  /** Lagos day key of the last accepted signal (one trade/pair/day). */
  tradedDayKey: string | null;
}

/** Deterministic [0,1) hash for the probabilistic fill model (no Math.random). */
function hash01(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 2 ** 32;
}

/** Closed bars of `tf` as of `decisionTime`, capped to the most recent `cap`. */
function closedSlice(bars: Bar[], tf: BacktestTimeframe, decisionTime: number, cap: number): Bar[] {
  const dur = TIMEFRAME_MS[tf];
  let lo = 0;
  let hi = bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((bars[mid] as Bar).time + dur <= decisionTime) lo = mid + 1;
    else hi = mid;
  }
  return bars.slice(Math.max(0, lo - cap), lo);
}

export function runMandateBacktest(input: MandateBacktestInput): MandateBacktestResult {
  const spreadPips = input.spreadPips ?? 1;
  const slippagePips = input.slippagePips ?? 0.2;
  const commissionPerLot = input.commissionUsdPerLot ?? 0;
  const riskUsd = input.riskUsd ?? MAX_RISK_PER_TRADE_USD;
  const streakAware = input.streakAwareRisk ?? true;
  const holdoutDays = input.holdoutDays ?? 0;
  const fillModel: FillModel = input.fillModel ?? { type: 'tradeThrough', bufferPips: 1 };
  void fillModel; void hash01; // no pending orders in either strategy; kept for option compat
  const lossCapUsd = input.lossCapUsd ?? 10;
  const enforceLossCap = input.enforceLossCap ?? true;
  const dailyProfitLockUsd = input.dailyProfitLockUsd === undefined ? 50 : input.dailyProfitLockUsd;
  const maxOpen = input.maxOpenPositions ?? MAX_OPEN_POSITIONS;
  const maxPending = input.maxPendingOrders ?? MAX_PENDING_ORDERS;
  const maxTotal = input.maxTotalExposures ?? MAX_TOTAL_EXPOSURES;
  const scanEveryMinutes = input.scanEveryMinutes ?? 15;
  const strategy: StrategyId = input.strategy ?? 'london_breakout';
  /** Intelligence upgrade: undefined/disabled = plain fixed-SL/TP rules. */
  const intelligence: IntelligenceOptions | undefined = input.intelligence?.enabled ? input.intelligence : undefined;
  const managementExits = { breakeven: 0, trailing: 0, trendFlip: 0, newsClose: 0 };

  const symbolInputs: SymbolInput[] = 'symbols' in input && input.symbols ? input.symbols : [input as SymbolInput];
  const states: SymbolState[] = symbolInputs.map((s) => {
    const bars = s.barsByTf ?? resampleM15(s.m15Bars ?? []);
    const sortedM15 = [...bars.m15].sort((a, b) => a.time - b.time);
    return {
      input: s,
      bars: { ...bars, m15: sortedM15 },
      h4: resampleBars(sortedM15, 'H4'),
      d1: resampleBars(sortedM15, 'D1'),
      pipSize: s.pipSize ?? pipSizeFor(s.symbol),
      events: s.events ?? input.events ?? [],
      open: null,
      queuedMarket: null,
      tradedDayKey: null,
    };
  });

  // lastTime is the newest bar across all symbols. Do NOT use
  // Math.max(...allM15.map(b => b.time)): spreading ~75k-125k timestamps
  // as function arguments blows the call stack ("Maximum call stack size
  // exceeded") — that is what killed every EURUSD backtest on 2026-12-18
  // (v1, v2 and v3 all errored the same way). Each state's bars are
  // already sorted, so the newest bar of each state is its last one.
  let lastTime = 0;
  for (const s of states) {
    const m15 = s.bars.m15;
    if (m15.length) lastTime = Math.max(lastTime, (m15[m15.length - 1] as Bar).time);
  }
  const holdoutStart = holdoutDays > 0 ? lastTime - holdoutDays * 86_400_000 : Number.POSITIVE_INFINITY;

  const trades: BacktestTradeRecord[] = [];
  let pendingPlaced = 0;
  let pendingFilled = 0;
  let pendingExpiredUnfilled = 0;
  let marketSkipped = 0;
  let scans = 0;
  let cumulativeNet = 0;
  let lossCapHaltedAt: number | null = null;
  const dailyRealised = new Map<string, number>();

  // --- Per-strategy diagnostics: one shared object, so
  // the result can say which gate ate the setups when a model fires 0 times.
  const diagnostics = emptyStrategyDiagnostics();

  // --- Safety-first guardrail state (mandate.ts rules, simulated) ---
  const maxLossStreak = input.maxConsecutiveLossesPerDay ?? MAX_CONSECUTIVE_LOSSES_PER_DAY;
  const maxDrawdownUsd = input.maxIntradayDrawdownUsd ?? MAX_INTRADAY_DRAWDOWN_USD;
  const spreadThreshold = input.spreadP90ThresholdPips;
  const spreadGuardBlocked =
    spreadThreshold !== undefined && Number.isFinite(spreadThreshold) && spreadPips > spreadThreshold;
  const guardrailSkips = { spread: 0, lossStreak: 0, usdDirection: 0, drawdown: 0 };
  /** Lagos day of the current loss streak, and its length (reset each day). */
  let lossStreakDay: string | null = null;
  let lossStreak = 0;
  /** Equity at the first scan of each Lagos day (baseline + realised). A position carried overnight Mon-Thu
   *  (only Friday 21:00 forces a close) contributes its floating only to the current-equity side, so the baseline
   *  is the same approximation as the live scan: exact when flat at day start. */
  const dayStartEquity = new Map<string, number>();
  /** Lagos days already paused by the intraday drawdown guardrail (sticky for the day). */
  const drawdownPausedDays = new Set<string>();
  const BASELINE_EQUITY_USD = 10_000;

  const commissionFor = (st: SymbolState, riskPips: number, tradeRiskUsd: number): number => {
    const pipValue = st.input.pipValuePerLotUsd ?? 10;
    const lots = riskPips > 0 ? tradeRiskUsd / (riskPips * pipValue) : 0;
    return commissionPerLot * lots;
  };

  const closePosition = (st: SymbolState, exitPrice: number, exitTime: number, reason: BacktestTradeRecord['exitReason']) => {
    const pos = st.open as OpenPosition;
    const dir = pos.side === 'BUY' ? 1 : -1;
    const pnlPips = ((exitPrice - pos.entry) * dir) / pos.pipSize;
    const grossUsd = (pnlPips / pos.riskPips) * pos.riskUsd;
    const netUsd = grossUsd - pos.commissionUsd;
    trades.push({
      symbol: pos.symbol,
      strategy: pos.strategy,
      side: pos.side,
      entryTime: pos.entryTime,
      exitTime,
      entry: pos.entry,
      exit: exitPrice,
      stopLoss: pos.stopLoss,
      takeProfit: pos.takeProfit,
      riskPips: round(pos.riskPips, 2),
      pnlPips: round(pnlPips, 2),
      rMultiple: round(netUsd / pos.riskUsd),
      grossUsd: round(grossUsd, 2),
      commissionUsd: round(pos.commissionUsd, 2),
      netUsd: round(netUsd, 2),
      exitReason: reason,
      zoneKind: pos.zoneKind,
      reason: pos.reason,
      holdout: pos.entryTime >= holdoutStart,
    });
    cumulativeNet += netUsd;
    const p = lagosParts(exitTime);
    const dayKey = `${p.year}-${p.month}-${p.day}`;
    dailyRealised.set(dayKey, (dailyRealised.get(dayKey) ?? 0) + netUsd);
    // Daily loss streak: resets on a new Lagos day; a win (or breakeven) resets it.
    if (lossStreakDay !== dayKey) {
      lossStreakDay = dayKey;
      lossStreak = 0;
    }
    lossStreak = netUsd < 0 ? lossStreak + 1 : 0;
    st.open = null;
  };

  /** Floating P/L (USD) of every open position, marked to the latest closed M15 bar as of `atTime`. */
  const floatingUsd = (atTime: number): number => {
    let total = 0;
    for (const s of states) {
      const pos = s.open;
      if (!pos) continue;
      const closed = closedSlice(s.bars.m15, 'M15', atTime, 1);
      const mark = closed.length ? (closed[closed.length - 1] as Bar).close : pos.entry;
      const dir = pos.side === 'BUY' ? 1 : -1;
      total += ((mark - pos.entry) * dir) / pos.pipSize / pos.riskPips * pos.riskUsd;
    }
    return total;
  };

  /** SL/TP/weekend exit check for an open position against one bar. Stop before target. */
  const checkExit = (st: SymbolState, bar: Bar) => {
    const pos = st.open;
    if (!pos) return;
    const slip = slippagePips * pos.pipSize;
    const buy = pos.side === 'BUY';
    const stopHit = buy ? bar.low <= pos.stopLoss : bar.high >= pos.stopLoss;
    const targetHit = buy ? bar.high >= pos.takeProfit : bar.low <= pos.takeProfit;
    if (stopHit) {
      // An intelligence-managed stop reports how it exited: a breakeven or
      // trailing stop being hit is not the same as the original stop.
      const reason: BacktestTradeRecord['exitReason'] =
        pos.stopKind === 'breakeven' ? 'breakevenStop' : pos.stopKind === 'trailing' ? 'trailingStop' : 'stopLoss';
      if (pos.stopKind === 'breakeven') managementExits.breakeven++;
      if (pos.stopKind === 'trailing') managementExits.trailing++;
      closePosition(st, buy ? pos.stopLoss - slip : pos.stopLoss + slip, bar.time + TIMEFRAME_MS.M15, reason);
      return;
    }
    if (targetHit) {
      closePosition(st, pos.takeProfit, bar.time + TIMEFRAME_MS.M15, 'takeProfit');
      return;
    }
    // Flat by 21:00 Lagos EVERY day (no overnight/weekend holding).
    if (bar.time + TIMEFRAME_MS.M15 >= lagosTimeOnDayOf(bar.time, 21, 0)) {
      const exit = buy ? bar.close - slip : bar.close + slip;
      closePosition(st, exit, bar.time + TIMEFRAME_MS.M15, 'sessionClose');
    }
  };

  const openFromSignal = (st: SymbolState, sig: StrategySignal, entry: number, entryTime: number) => {
    // Streak-aware risk (mandate.ts): USD 2 fresh, USD 1 after a losing
    // trade earlier in the same Lagos day. A pending limit is sized at fill
    // time, so the streak then — not the streak at placement — decides.
    const p = lagosParts(entryTime);
    const entryDayKey = `${p.year}-${p.month}-${p.day}`;
    const dayStreak = lossStreakDay === entryDayKey ? lossStreak : 0;
    const tradeRiskUsd = streakAware ? streakAwareRiskUsd(dayStreak, riskUsd) : riskUsd;
    st.open = {
      symbol: st.input.symbol,
      strategy: sig.strategy,
      side: sig.side,
      entryTime,
      entry,
      stopLoss: sig.stopLoss,
      takeProfit: sig.takeProfit,
      riskPips: sig.riskPips,
      riskUsd: tradeRiskUsd,
      pipSize: st.pipSize,
      commissionUsd: commissionFor(st, sig.riskPips, tradeRiskUsd),
      zoneKind: sig.zone.kind,
      reason: sig.reason,
      bestFavourable: entry,
      stopKind: 'initial',
    };
  };

  // Unified timeline: every M15 bar of every symbol, in time order.
  const timeline: { st: SymbolState; bar: Bar }[] = states
    .flatMap((st) => st.bars.m15.map((bar) => ({ st, bar })))
    .sort((a, b) => a.bar.time - b.bar.time);

  for (const { st, bar } of timeline) {
    const barClose = bar.time + TIMEFRAME_MS.M15;

    // 1) Queued market order fills at this bar's open (adverse spread+slippage).
    if (st.queuedMarket && !st.open) {
      const sig = st.queuedMarket;
      st.queuedMarket = null;
      const adverse = (spreadPips + slippagePips) * st.pipSize;
      const entry = sig.side === 'BUY' ? bar.open + adverse : bar.open - adverse;
      const gappedThroughStop = sig.side === 'BUY' ? entry <= sig.stopLoss : entry >= sig.stopLoss;
      if (gappedThroughStop) marketSkipped++;
      else openFromSignal(st, sig, entry, bar.time);
    }

    // 2) Intelligence management (when enabled): breakeven / trailing /
    //    early close, modelled bar by bar on the same data the live scan
    //    uses. Runs before the exit check so a moved stop can be hit by
    //    this bar. The news close is NOT modelled: no historical calendar
    //    feed exists (same documented limit as the entry blackout).
    if (st.open && intelligence) {
      const pos = st.open;
      pos.bestFavourable = pos.side === 'BUY'
        ? Math.max(pos.bestFavourable, bar.high)
        : Math.min(pos.bestFavourable, bar.low);
      const action = manageOpenPosition({
        position: {
          side: pos.side, entry: pos.entry, stopLoss: pos.stopLoss, takeProfit: pos.takeProfit,
          riskPips: pos.riskPips, pipSize: pos.pipSize, bestFavourable: pos.bestFavourable,
        },
        symbol: st.input.symbol,
        now: barClose,
        h1: closedSlice(st.bars.h1, 'H1', barClose, 60),
        h4: closedSlice(st.h4, 'H4', barClose, 60),
        d1: closedSlice(st.d1, 'D1', barClose, 30),
        events: st.events,
        eventsKnown: false,
        options: intelligence,
      });
      if (action.type === 'close') {
        if (action.reason === 'trendFlip') managementExits.trendFlip++;
        else managementExits.newsClose++;
        const exit = pos.side === 'BUY' ? bar.close - slippagePips * pos.pipSize : bar.close + slippagePips * pos.pipSize;
        closePosition(st, exit, barClose, action.reason);
      } else if (action.type === 'moveStop') {
        pos.stopLoss = action.stopLoss;
        pos.stopKind = action.reason.startsWith('breakeven') ? 'breakeven' : 'trailing';
      }
    }

    // 3) Exits on this bar (including a position filled on it: stop-before-target).
    checkExit(st, bar);

    // 4) Scan at bar close, on the mandate cadence.
    const p = lagosParts(barClose);
    const minuteOfDay = p.hour * 60 + p.minute;
    if (minuteOfDay % scanEveryMinutes !== 0) continue;
    if (!isTradingWindowLocal(barClose)) continue;
    if (st.open || st.queuedMarket) continue;
    if (st.tradedDayKey === lagosDayKey(barClose)) continue; // one trade per pair per day
    scans++;
    if (blackoutForLocal(st.input.symbol, st.events, barClose)) continue;
    if (enforceLossCap && cumulativeNet <= -lossCapUsd) {
      if (lossCapHaltedAt === null) lossCapHaltedAt = barClose;
      continue;
    }
    if (dailyProfitLockUsd !== null) {
      const dayKey = `${p.year}-${p.month}-${p.day}`;
      if ((dailyRealised.get(dayKey) ?? 0) >= dailyProfitLockUsd) continue;
    }
    // Guardrails (same rules as the live scan; skipped entries are counted).
    const dayKey = `${p.year}-${p.month}-${p.day}`;
    if (spreadGuardBlocked) {
      guardrailSkips.spread++;
      continue;
    }
    if (lossStreakDay === dayKey && lossStreak >= maxLossStreak) {
      guardrailSkips.lossStreak++;
      continue;
    }
    if (drawdownPausedDays.has(dayKey)) {
      guardrailSkips.drawdown++;
      continue;
    }
    if (!dayStartEquity.has(dayKey)) dayStartEquity.set(dayKey, BASELINE_EQUITY_USD + cumulativeNet);
    const currentEquity = BASELINE_EQUITY_USD + cumulativeNet + floatingUsd(barClose);
    if ((dayStartEquity.get(dayKey) as number) - currentEquity >= maxDrawdownUsd) {
      drawdownPausedDays.add(dayKey);
      guardrailSkips.drawdown++;
      continue;
    }
    const openCount = states.filter((s) => s.open || s.queuedMarket).length;
    const pendingCount = 0; // neither strategy places pending orders

    const barsByTf: StrategyBars = {
      h1: closedSlice(st.bars.h1, 'H1', barClose, 300),
      m15: closedSlice(st.bars.m15, 'M15', barClose, 400),
      h4: closedSlice(st.h4, 'H4', barClose, 100),
      d1: closedSlice(st.d1, 'D1', barClose, 60),
    };
    const { signal } = evaluateStrategy(strategy, st.input.symbol, barsByTf, st.pipSize, barClose, {
      events: st.events,
      enforceBlackout: true,
      diagnostics,
      params: input.strategyParams,
      intelligence,
    });
    if (!signal) continue;
    // Correlation guard: at most one USD-long and one USD-short exposure at
    // once, counting open positions, resting pendings and queued market orders.
    const newDirection = usdDirectionFor(signal.symbol, signal.side);
    if (newDirection !== null) {
      let usdLong = 0;
      let usdShort = 0;
      for (const s of states) {
        for (const held of [
          s.open ? { symbol: s.open.symbol, side: s.open.side } : null,
          s.queuedMarket ? { symbol: s.queuedMarket.symbol, side: s.queuedMarket.side } : null,
        ]) {
          if (!held) continue;
          const d = usdDirectionFor(held.symbol, held.side);
          if (d === 'long') usdLong++;
          else if (d === 'short') usdShort++;
        }
      }
      if ((newDirection === 'long' && usdLong >= 1) || (newDirection === 'short' && usdShort >= 1)) {
        guardrailSkips.usdDirection++;
        continue;
      }
    }
    if (openCount >= maxOpen || openCount + pendingCount >= maxTotal) continue;
    st.queuedMarket = signal;
    st.tradedDayKey = lagosDayKey(barClose);
  }

  // End of data: close anything still open at its last close; count live pendings.
  const pendingAtEnd = 0;
  for (const st of states) {
    if (st.open && st.bars.m15.length) {
      const last = st.bars.m15[st.bars.m15.length - 1] as Bar;
      const slip = slippagePips * st.pipSize;
      closePosition(st, st.open.side === 'BUY' ? last.close - slip : last.close + slip, last.time + TIMEFRAME_MS.M15, 'endOfData');
    }
  }

  trades.sort((a, b) => a.entryTime - b.entryTime);
  const devTrades = trades.filter((t) => !t.holdout);
  const holdoutTrades = trades.filter((t) => t.holdout);
  const metrics = computeMetrics(devTrades, riskUsd, lossCapUsd);
  const holdout = holdoutDays > 0 ? computeMetrics(holdoutTrades, riskUsd, lossCapUsd) : null;
  const perStrategy: Record<StrategyId, MandateMetrics> = {
    london_breakout: computeMetrics(devTrades.filter((t) => t.strategy === 'london_breakout'), riskUsd, lossCapUsd),
    range_mean_reversion: computeMetrics(devTrades.filter((t) => t.strategy === 'range_mean_reversion'), riskUsd, lossCapUsd),
    trend_pullback: computeMetrics(devTrades.filter((t) => t.strategy === 'trend_pullback'), riskUsd, lossCapUsd),
  };
  const perPair: Record<string, MandateMetrics> = {};
  for (const s of symbolInputs) {
    perPair[s.symbol] = computeMetrics(devTrades.filter((t) => t.symbol === s.symbol), riskUsd, lossCapUsd);
  }

  return {
    metrics,
    holdout,
    holdoutDays,
    all: computeMetrics(trades, riskUsd, lossCapUsd),
    strategy,
    perStrategy,
    perPair,
    trades,
    pendingPlaced,
    pendingFilled,
    pendingExpiredUnfilled,
    pendingAtEnd,
    marketSkipped,
    scans,
    lossCapHaltedAt,
    guardrailSkips,
    spreadGuardBlocked,
    strategyDiagnostics: diagnostics,
    intelligenceSkips: { direction: diagnostics.directionBlocked, quality: diagnostics.qualityBlocked },
    managementExits,
    notes: [
      ...(spreadGuardBlocked
        ? [
            `Spread guard blocked every entry: assumed spread ${spreadPips} pips is wider than the measured p90 threshold ${spreadThreshold as number} pips.`,
          ]
        : []),
      ...(intelligence
        ? [
            `Intelligence upgrade enabled on these rules (${describeIntelligenceOptions(intelligence)}). This PASS/FAIL judges the intelligence version only — it does not carry over the fixed-SL/TP PASS, and the fixed version's PASS does not apply here. Breakeven/trailing/trend-flip exits are modelled (${managementExits.breakeven} breakeven stops hit, ${managementExits.trailing} trailing stops hit, ${managementExits.trendFlip} trend-flip closes); the news close is NOT modelled (no historical calendar feed — the live scan does close before news, so live can exit earlier than shown here).`,
          ]
        : []),
      ...(input.notes ?? []),
    ],
    verdict: verdictFor(metrics, holdout, perPair, lossCapHaltedAt, lossCapUsd),
  };
}
