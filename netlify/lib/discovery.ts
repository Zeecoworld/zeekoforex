/**
 * Capped auto-discovery ("strategy discovery", Isaac 2026-12-18: "build it,
 * but cap the search so it can't overfit").
 *
 * The bot searches for rules instead of Isaac hand-writing them: it tries a
 * bounded, seeded set of parameter variations of the SAME 3 strategies,
 * scores each on in-sample history, and only trusts the ones that ALSO
 * survive a sealed 180-day validation window they never saw during the
 * search. Discovery SUGGESTS ONLY: it never writes rule sets, never
 * enables a strategy, never trades. A surviving candidate still has to be
 * written as a frozen rule set by Isaac and pass its one-shot backtest.
 *
 * Anti-overfit caps (enforced in code, not just docs):
 *  - Bounded search: default 60 candidates per strategy+pair, hard cap 120.
 *    Seeded (deterministic): the same seed + data gives the same search.
 *  - Walk-forward split: in-sample = history before the last 180 days;
 *    validation = the last 180 days, never used to pick candidates.
 *  - In-sample gate: >=30 trades, expectancy >= 0.1R, PF >= 1.2, net > 0,
 *    no loss-cap halt, worst streak loss < USD 10.
 *  - Validation gate: >=10 trades, expectancy > 0, PF >= 1.0, net > 0,
 *    no loss-cap halt, worst streak loss < USD 10.
 *  - A candidate that passes in-sample but fails validation is REJECTED
 *    (counted in `rejected.validation`, never returned).
 *  - Ranked by VALIDATION expectancy, then validation PF — never by
 *    in-sample numbers, which is where overfitting hides.
 *  - Risk is fixed, never searched: USD 2/trade (USD 1 after a loss),
 *    USD 10 total cap, RR >= 2, flat by 21:00 Lagos, same guardrails as
 *    the backtest. Discovery cannot invent leverage, a bigger cap, or
 *    overnight holding.
 *
 * Honest limits: validation is only 180 days; a rule can still be lucky
 * on both windows. 60-120 candidates per pair is a small search on purpose
 * — a bigger search would find luckier pasts, not better rules. London
 * breakout already failed its manual backtests on EURUSD and GBPUSD
 * (both cap-halted); discovery may find nothing for it, and "no
 * survivors" is a valid, honest answer.
 *
 * Pure + deterministic (no I/O, no Math.random, no Date.now): the
 * background function fetches history and stores results; this module
 * only searches bars it is given, so the selftest can run it on
 * synthetic data.
 */
import {
  MAX_RISK_PER_TRADE_USD,
} from './mandate';
import {
  runMandateBacktest,
  type MandateBacktestResult,
  type MandateMetrics,
} from './mandate-backtest';
import {
  DEFAULT_STRATEGY_PARAMS,
  validateStrategyParams,
  type StrategyId,
  type StrategyParams,
} from './two-strategies';
import { STUDY_HOLDOUT_DAYS } from '../../lib/pipeline';
import type { Bar } from './bars';

export const DISCOVERY_HOLDOUT_DAYS = STUDY_HOLDOUT_DAYS; // 180, sealed validation window
export const DISCOVERY_DEFAULT_CANDIDATES = 60;
export const DISCOVERY_MAX_CANDIDATES = 120;

/** In-sample gate — a candidate must clear ALL of these to be validated. */
export const DISCOVERY_IN_SAMPLE_GATE = {
  minTrades: 30,
  minExpectancyR: 0.1,
  minProfitFactor: 1.2,
  /** Worst per-candidate streak loss must stay strictly inside the cap. */
  capUsd: 10,
} as const;

/** Validation (holdout) gate — the anti-overfit check. */
export const DISCOVERY_VALIDATION_GATE = {
  minTrades: 10,
  minExpectancyR: 0,
  minProfitFactor: 1.0,
  capUsd: 10,
} as const;

export interface DiscoveryMetrics {
  trades: number;
  expectancyR: number;
  profitFactor: number | null;
  netUsd: number;
  longestLossStreak: number;
  streakLossUsd: number;
  lossCapHalted: boolean;
}

export interface DiscoveryCandidate {
  strategy: StrategyId;
  /** Pairs this exact parameter set survived on (1 = per-pair only). */
  pairs: string[];
  /** True when the same parameters survived on 2+ pairs (pooled). */
  pooled: boolean;
  params: StrategyParams;
  inSample: DiscoveryMetrics;
  validation: DiscoveryMetrics;
  /** Pooled validation totals across `pairs` (same as validation for 1 pair). */
  pooledValidation: DiscoveryMetrics & { breadthPairsNetNonNegative: number };
}

export interface DiscoverySearchResult {
  strategy: StrategyId;
  symbol: string;
  seed: number;
  maxCandidates: number;
  evaluated: number;
  inSampleSurvivors: number;
  /** Why candidates died: inSample / validation / noTrades. */
  rejected: Record<string, number>;
  candidates: DiscoveryCandidate[];
  /** Empty when the run finished; set when it stopped early / had too little data. */
  note: string;
}

/** What the background function stores in ct_discovery_runs.result. */
export interface DiscoveryRunResult {
  kind: 'discovery';
  strategy: StrategyId;
  symbols: string[];
  seed: number;
  maxCandidates: number;
  complete: boolean;
  partial: boolean;
  note: string;
  perPair: Array<{
    symbol: string;
    evaluated: number;
    inSampleSurvivors: number;
    rejected: Record<string, number>;
    note: string;
  }>;
  candidates: DiscoveryCandidate[];
}

// ---------------------------------------------------------------------------
// Deterministic RNG (mulberry32 over a string seed — no Math.random)
// ---------------------------------------------------------------------------

function seedFromString(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Candidate generation (bounded, seeded)
// ---------------------------------------------------------------------------

type OptionPool = Partial<Record<keyof StrategyParams, Array<number>>>;

const LONDON_POOL: OptionPool = {
  rangeStartMin: [480, 540, 600],
  rangeEndMin: [600, 660, 720],
  entryCutoffMin: [900, 960, 1020],
  retestWindowBars: [6, 8, 12],
  breakoutBufferPips: [1, 2, 3],
  rangeMinAtrMult: [0.5, 0.8, 1.2],
  rangeMaxAtrMult: [3, 5, 8],
  minRangePips: [8, 12, 18],
  maxRangePips: [50, 80, 120],
  invalidationPips: [2, 3, 4],
  chaseFrac: [0.3, 0.5, 0.7],
  rrTarget: [2, 2.5, 3],
};

const MEANREV_POOL: OptionPool = {
  bbPeriod: [14, 20, 30],
  bbMult: [1.5, 2, 2.5],
  rsiPeriod: [10, 14, 21],
  rsiLow: [25, 30, 35],
  rsiHigh: [65, 70, 75],
  adxPeriod: [10, 14, 21],
  adxMax: [15, 20, 25, 30],
  rrTarget: [2, 2.5, 3],
};

const TRENDPULLBACK_POOL: OptionPool = {
  trendEmaFast: [10, 20, 30],
  trendEmaSlow: [30, 40, 50],
  pullbackEmaPeriod: [10, 20, 30],
  pullbackMaxDistPips: [2, 5, 10],
  pullbackLookbackBars: [3, 6, 12],
  stopBufferPips: [1, 2, 3],
  rrTarget: [2, 2.5, 3],
};

function poolFor(strategy: StrategyId): OptionPool {
  if (strategy === 'london_breakout') return LONDON_POOL;
  if (strategy === 'trend_pullback') return TRENDPULLBACK_POOL;
  return MEANREV_POOL;
}

/**
 * Bounded candidate list: defaults first (the manual rule is always
 * tested), then seeded random picks from the option pools, deduplicated.
 * Deterministic for a given strategy + seed.
 */
export function generateCandidates(strategy: StrategyId, maxCandidates: number, seed: number): StrategyParams[] {
  const cap = Math.max(1, Math.min(DISCOVERY_MAX_CANDIDATES, Math.floor(maxCandidates)));
  const rng = mulberry32(seedFromString(`${strategy}:${seed}`));
  const pool = poolFor(strategy);
  const keys = Object.keys(pool) as Array<keyof StrategyParams>;
  const seen = new Set<string>();
  const out: StrategyParams[] = [];
  const push = (params: StrategyParams): void => {
    const key = JSON.stringify(params);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(params);
  };
  push({ ...DEFAULT_STRATEGY_PARAMS });
  let guard = 0;
  while (out.length < cap && guard < cap * 50) {
    guard++;
    const next = { ...DEFAULT_STRATEGY_PARAMS };
    for (const k of keys) {
      const options = pool[k] as Array<number>;
      next[k] = options[Math.floor(rng() * options.length)] as never;
    }
    const checked = validateStrategyParams(next);
    if (checked.ok) push(checked.params);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Gates
// ---------------------------------------------------------------------------

function metricsOf(result: MandateBacktestResult): DiscoveryMetrics {
  const m: MandateMetrics = result.metrics;
  return {
    trades: m.trades,
    expectancyR: m.expectancyR,
    profitFactor: m.profitFactor,
    netUsd: m.netUsd,
    longestLossStreak: m.longestLossStreak,
    streakLossUsd: m.streakSurvival.streakLossUsd,
    lossCapHalted: result.lossCapHaltedAt !== null,
  };
}

export function passesInSample(m: DiscoveryMetrics): boolean {
  const g = DISCOVERY_IN_SAMPLE_GATE;
  const pf = m.profitFactor ?? Number.POSITIVE_INFINITY;
  return (
    m.trades >= g.minTrades &&
    m.expectancyR >= g.minExpectancyR &&
    pf >= g.minProfitFactor &&
    m.netUsd > 0 &&
    !m.lossCapHalted &&
    m.streakLossUsd < g.capUsd
  );
}

export function passesValidation(m: DiscoveryMetrics): boolean {
  const g = DISCOVERY_VALIDATION_GATE;
  const pf = m.profitFactor ?? Number.POSITIVE_INFINITY;
  return (
    m.trades >= g.minTrades &&
    m.expectancyR > g.minExpectancyR &&
    pf >= g.minProfitFactor &&
    m.netUsd > 0 &&
    !m.lossCapHalted &&
    m.streakLossUsd < g.capUsd
  );
}

function splitBars(m15Bars: Bar[], holdoutDays: number): { inSample: Bar[]; validation: Bar[] } {
  const sorted = [...m15Bars].sort((a, b) => a.time - b.time);
  if (sorted.length === 0) return { inSample: [], validation: [] };
  const lastTime = (sorted[sorted.length - 1] as Bar).time;
  const holdoutStart = lastTime - holdoutDays * 86_400_000;
  return {
    inSample: sorted.filter((b) => b.time < holdoutStart),
    validation: sorted.filter((b) => b.time >= holdoutStart),
  };
}

function runOnce(args: {
  strategy: StrategyId;
  symbol: string;
  bars: Bar[];
  params: StrategyParams;
  spreadPips: number;
}): MandateBacktestResult {
  return runMandateBacktest({
    symbols: [{ symbol: args.symbol, m15Bars: args.bars, events: [] }],
    spreadPips: args.spreadPips,
    spreadP90ThresholdPips: args.spreadPips,
    holdoutDays: 0,
    strategy: args.strategy,
    strategyParams: args.params,
    riskUsd: MAX_RISK_PER_TRADE_USD,
    lossCapUsd: DISCOVERY_IN_SAMPLE_GATE.capUsd,
  });
}

// ---------------------------------------------------------------------------
// Search (one strategy + one pair)
// ---------------------------------------------------------------------------

export function searchDiscovery(input: {
  strategy: StrategyId;
  symbol: string;
  m15Bars: Bar[];
  spreadPips: number;
  seed?: number;
  maxCandidates?: number;
}): DiscoverySearchResult {
  const strategy = input.strategy;
  const symbol = input.symbol.toUpperCase();
  const seed = input.seed ?? 1;
  const maxCandidates = Math.max(1, Math.min(DISCOVERY_MAX_CANDIDATES, Math.floor(input.maxCandidates ?? DISCOVERY_DEFAULT_CANDIDATES)));
  const rejected: Record<string, number> = { inSample: 0, validation: 0, noTrades: 0 };
  const empty: DiscoverySearchResult = {
    strategy, symbol, seed, maxCandidates,
    evaluated: 0, inSampleSurvivors: 0, rejected, candidates: [],
    note: '',
  };
  if (input.m15Bars.length < 20_000) {
    return { ...empty, note: `Only ${input.m15Bars.length} M15 bars for ${symbol}; discovery needs at least 20,000 (3 years requested).` };
  }
  const { inSample, validation } = splitBars(input.m15Bars, DISCOVERY_HOLDOUT_DAYS);
  if (inSample.length < 10_000 || validation.length < 1_000) {
    return { ...empty, note: `History split too short for ${symbol}: ${inSample.length} in-sample bars, ${validation.length} validation bars.` };
  }
  const candidates = generateCandidates(strategy, maxCandidates, seed);
  const survivors: DiscoveryCandidate[] = [];
  for (const params of candidates) {
    const inResult = runOnce({ strategy, symbol, bars: inSample, params, spreadPips: input.spreadPips });
    const inMetrics = metricsOf(inResult);
    if (inMetrics.trades === 0) {
      rejected.noTrades = (rejected.noTrades ?? 0) + 1;
      continue;
    }
    if (!passesInSample(inMetrics)) {
      rejected.inSample = (rejected.inSample ?? 0) + 1;
      continue;
    }
    const valResult = runOnce({ strategy, symbol, bars: validation, params, spreadPips: input.spreadPips });
    const valMetrics = metricsOf(valResult);
    if (!passesValidation(valMetrics)) {
      // The anti-overfit cut: looked good in-sample, failed unseen data.
      rejected.validation = (rejected.validation ?? 0) + 1;
      continue;
    }
    survivors.push({
      strategy,
      pairs: [symbol],
      pooled: false,
      params,
      inSample: inMetrics,
      validation: valMetrics,
      pooledValidation: { ...valMetrics, breadthPairsNetNonNegative: valMetrics.netUsd >= 0 ? 1 : 0 },
    });
  }
  survivors.sort((a, b) => {
    const pf = (m: DiscoveryMetrics): number => m.profitFactor ?? 999;
    return b.validation.expectancyR - a.validation.expectancyR || pf(b.validation) - pf(a.validation);
  });
  return {
    strategy,
    symbol,
    seed,
    maxCandidates,
    evaluated: candidates.length,
    inSampleSurvivors: survivors.length + (rejected.validation ?? 0),
    rejected,
    candidates: survivors.slice(0, 3),
    note: survivors.length === 0 ? `No candidate survived both gates for ${symbol} — that is a valid answer, not an error. Do not loosen the gates to force one.` : '',
  };
}

// ---------------------------------------------------------------------------
// Pooling across pairs (same parameters, several pairs)
// ---------------------------------------------------------------------------

/**
 * Group per-pair survivors by identical parameters. A group that survived
 * on 2+ pairs is pooled: its validation numbers are aggregated across
 * those pairs and it must clear the pooled validation gate
 * (>=30 validation trades pooled, weighted expectancy > 0, net > 0, no cap
 * halt anywhere, worst streak < USD 10). Ranked by pooled validation
 * expectancy, then PF. Per-pair survivors that are not in a pooled group
 * keep pooled=false and are ranked after pooled groups.
 */
export function topCandidatesAcrossPairs(perPair: DiscoveryCandidate[][]): DiscoveryCandidate[] {
  const byKey = new Map<string, DiscoveryCandidate[]>();
  for (const list of perPair) {
    for (const c of list) {
      const key = JSON.stringify(c.params);
      const group = byKey.get(key) ?? [];
      group.push(c);
      byKey.set(key, group);
    }
  }
  const pooled: DiscoveryCandidate[] = [];
  const single: DiscoveryCandidate[] = [];
  for (const group of byKey.values()) {
    if (group.length < 2) {
      single.push(...group);
      continue;
    }
    const first = group[0] as DiscoveryCandidate;
    const totalTrades = group.reduce((s, c) => s + c.validation.trades, 0);
    const weightedExp =
      totalTrades > 0
        ? group.reduce((s, c) => s + c.validation.expectancyR * c.validation.trades, 0) / totalTrades
        : 0;
    const netUsd = Math.round(group.reduce((s, c) => s + c.validation.netUsd, 0) * 100) / 100;
    // Pooled PF is NOT estimated from per-pair net sums (net is not gross
    // win/loss) — it is reported as unavailable rather than invented.
    const worstStreak = Math.max(...group.map((c) => c.validation.streakLossUsd));
    const anyHalt = group.some((c) => c.validation.lossCapHalted);
    const breadth = group.filter((c) => c.validation.netUsd >= 0).length;
    const inTrades = group.reduce((s, c) => s + c.inSample.trades, 0);
    const inWeightedExp =
      inTrades > 0 ? group.reduce((s, c) => s + c.inSample.expectancyR * c.inSample.trades, 0) / inTrades : 0;
    const inNet = Math.round(group.reduce((s, c) => s + c.inSample.netUsd, 0) * 100) / 100;
    if (totalTrades < 30 || weightedExp <= 0 || netUsd <= 0 || anyHalt || worstStreak >= DISCOVERY_VALIDATION_GATE.capUsd) {
      single.push(...group);
      continue;
    }
    pooled.push({
      strategy: first.strategy,
      pairs: [...new Set(group.flatMap((c) => c.pairs))].sort(),
      pooled: true,
      params: first.params,
      inSample: {
        trades: inTrades,
        expectancyR: Math.round(inWeightedExp * 10000) / 10000,
        profitFactor: null,
        netUsd: inNet,
        longestLossStreak: Math.max(...group.map((c) => c.inSample.longestLossStreak)),
        streakLossUsd: Math.max(...group.map((c) => c.inSample.streakLossUsd)),
        lossCapHalted: group.some((c) => c.inSample.lossCapHalted),
      },
      validation: {
        trades: totalTrades,
        expectancyR: Math.round(weightedExp * 10000) / 10000,
        profitFactor: null,
        netUsd,
        longestLossStreak: Math.max(...group.map((c) => c.validation.longestLossStreak)),
        streakLossUsd: worstStreak,
        lossCapHalted: anyHalt,
      },
      pooledValidation: {
        trades: totalTrades,
        expectancyR: Math.round(weightedExp * 10000) / 10000,
        profitFactor: null,
        netUsd,
        longestLossStreak: Math.max(...group.map((c) => c.validation.longestLossStreak)),
        streakLossUsd: worstStreak,
        lossCapHalted: anyHalt,
        breadthPairsNetNonNegative: breadth,
      },
    });
  }
  const pf = (m: DiscoveryMetrics): number => m.profitFactor ?? 999;
  pooled.sort((a, b) => b.validation.expectancyR - a.validation.expectancyR || pf(b.validation) - pf(a.validation));
  single.sort((a, b) => b.validation.expectancyR - a.validation.expectancyR || pf(b.validation) - pf(a.validation));
  return [...pooled, ...single].slice(0, 3);
}

// ---------------------------------------------------------------------------
// Reason text for the frozen rule-set form
// ---------------------------------------------------------------------------

export function discoveryReasonText(c: DiscoveryCandidate): string {
  const fmt = (m: DiscoveryMetrics): string =>
    `${m.trades} trades, ${m.expectancyR}R expectancy, PF ${m.profitFactor ?? 'n/a'}, net USD ${m.netUsd}, worst streak USD ${m.streakLossUsd}`;
  const scope = c.pooled ? `pooled across ${c.pairs.join(', ')}` : `on ${c.pairs[0] as string}`;
  return (
    `Auto-discovery 2026-12-18: ${c.strategy} parameters found by capped search ` +
    `(seeded, max 120 candidates, in-sample gate 30+ trades / 0.1R / PF 1.2, ` +
    `sealed 180-day validation gate 10+ trades / expectancy > 0 / PF 1.0, ` +
    `worst streak inside the USD 10 cap) ${scope} — in-sample ${fmt(c.inSample)}; ` +
    `validation ${fmt(c.validation)}. Still needs its one-shot backtest: ` +
    `FAIL means kill it, not tweak it.`
  );
}

/** Short parameter summary for tables (only non-default values). */
export function nonDefaultParams(params: StrategyParams): string {
  const out: string[] = [];
  for (const [k, v] of Object.entries(params) as Array<[keyof StrategyParams, number]>) {
    const d = DEFAULT_STRATEGY_PARAMS[k];
    if (v !== d) out.push(`${k}=${v}`);
  }
  return out.length ? out.join(', ') : 'defaults (manual rule)';
}
