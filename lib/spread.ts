/**
 * Measured spreads: pure helpers (no I/O), shared by the sampler, the mandate rule sets, the live spread guard and
 * the UI.
 *
 * The sampler stores one spread reading (in pips) per pair every ~5 minutes. The mandate then uses a CAUTIOUS value
 * from those readings (the 90th percentile, i.e. wider than 9 out of 10 readings) so a trade has to survive realistic
 * costs, not the best moment of the day — and the live scan refuses to trade when the current spread is wider than it.
 */

export const MIN_SPREAD_SAMPLES = 300; // roughly 1 trading day of 5-minute readings, but we also need several days
export const MIN_SPREAD_DAYS = 3;
export const SPREAD_LOOKBACK_DAYS = 30;

export interface SpreadSummaryRow {
  symbol: string;
  environment: string;
  samples: number;
  first_at: string;
  last_at: string;
  median_pips: number;
  p90_pips: number;
  max_pips: number;
}

export type SpreadP90Result =
  | { ok: true; spreadPips: number; detail: string }
  | { ok: false; reason: string };

/** Turns the database summary for one symbol into the p90 spread the mandate should use (or says why it can't yet). */
export function spreadP90From(row: SpreadSummaryRow | undefined, extraPips: number): SpreadP90Result {
  if (!row) return { ok: false, reason: 'no spread readings yet' };
  const days = (Date.parse(row.last_at) - Date.parse(row.first_at)) / 86_400_000;
  if (row.samples < MIN_SPREAD_SAMPLES) {
    return { ok: false, reason: `${row.samples} readings so far, need ${MIN_SPREAD_SAMPLES}` };
  }
  if (days < MIN_SPREAD_DAYS) {
    return { ok: false, reason: `readings cover ${days.toFixed(1)} days, need ${MIN_SPREAD_DAYS}` };
  }
  const extra = Number.isFinite(extraPips) && extraPips > 0 ? extraPips : 0;
  const spreadPips = Math.ceil((Number(row.p90_pips) + extra) * 100) / 100;
  return {
    ok: true,
    spreadPips,
    detail: `p90 ${Number(row.p90_pips).toFixed(2)}${extra ? ` + ${extra} extra` : ''} from ${row.samples} readings over ${days.toFixed(1)} days`,
  };
}

export const median = (xs: number[]): number => {
  if (xs.length === 0) return Number.NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
};

/**
 * Collects bid/ask from cTrader spot events. An event may carry only the bid or only the ask, so we remember the
 * latest of each and record a spread whenever both are known. Prices are integers in 1/100000 of a price unit.
 */
export class SpotCollector {
  private readonly bid = new Map<number, number>();
  private readonly ask = new Map<number, number>();
  private readonly seen = new Map<number, number[]>();

  feed(payload: Record<string, unknown>): void {
    const id = Number(payload.symbolId);
    if (!Number.isFinite(id)) return;
    const b = Number(payload.bid);
    const a = Number(payload.ask);
    if (payload.bid !== undefined && Number.isFinite(b) && b > 0) this.bid.set(id, b);
    if (payload.ask !== undefined && Number.isFinite(a) && a > 0) this.ask.set(id, a);
    const cb = this.bid.get(id);
    const ca = this.ask.get(id);
    if (cb === undefined || ca === undefined || ca < cb) return; // crossed or incomplete quote: ignore
    this.seen.set(id, [...(this.seen.get(id) ?? []), (ca - cb) / 100_000]);
  }

  /** Observed spreads in PRICE units per symbolId. */
  results(): Map<number, number[]> {
    return this.seen;
  }
}
