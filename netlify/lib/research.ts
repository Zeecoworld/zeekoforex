import { CTraderError } from './ctrader';
import type { Bar } from './bars';

/** The only part of the cTrader client the history fetcher needs (makes it easy to test). */
export interface TrendbarSource {
  getTrendbars(symbolId: number, period: number, fromTimestamp: number, toTimestamp: number): Promise<Bar[]>;
}

const CHUNK_BARS = 500; // candles requested per call (20 days on H1, which is known to work)
const REQUESTS_PER_BATCH = 4; // cTrader allows roughly 5 historical-data requests per second
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const isRateLimit = (err: unknown): boolean => err instanceof CTraderError && /FREQUENCY|RATE|TOO_MANY/i.test(err.message);

/**
 * Fetches one range. If cTrader rejects it (for example a range wider than it allows for that timeframe),
 * the range is split in half and retried, so unknown per-timeframe limits degrade gracefully.
 */
async function fetchRange(
  source: TrendbarSource,
  symbolId: number,
  period: number,
  from: number,
  to: number,
  splitDepth: number,
  gapMs: number,
): Promise<Bar[]> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await source.getTrendbars(symbolId, period, from, to);
    } catch (err) {
      if (isRateLimit(err) && attempt < 4) {
        await sleep(gapMs * 2 * (attempt + 1));
        continue;
      }
      if (err instanceof CTraderError && err.kind === 'api' && splitDepth > 0 && to - from > 3_600_000) {
        const mid = Math.floor((from + to) / 2);
        const first = await fetchRange(source, symbolId, period, from, mid, splitDepth - 1, gapMs);
        await sleep(gapMs / 4);
        const second = await fetchRange(source, symbolId, period, mid, to, splitDepth - 1, gapMs);
        return [...first, ...second];
      }
      throw err;
    }
  }
}

/** Downloads candles for [fromMs, toMs], throttled to respect cTrader's historical-data rate limit. */
export async function fetchHistory(
  source: TrendbarSource,
  symbolId: number,
  period: number,
  periodMs: number,
  fromMs: number,
  toMs: number,
  onProgress?: (done: number, total: number) => void | Promise<void>,
  gapMs = 1050,
): Promise<Bar[]> {
  const chunkMs = periodMs * CHUNK_BARS;
  const ranges: Array<[number, number]> = [];
  for (let from = fromMs; from < toMs; from += chunkMs) ranges.push([from, Math.min(from + chunkMs, toMs)]);

  const byTime = new Map<number, Bar>();
  for (let i = 0; i < ranges.length; i += REQUESTS_PER_BATCH) {
    const batch = ranges.slice(i, i + REQUESTS_PER_BATCH);
    const results = await Promise.all(
      batch.map(([from, to]) => fetchRange(source, symbolId, period, from, to, 3, gapMs)),
    );
    for (const bars of results) for (const b of bars) byTime.set(b.time, b);
    await onProgress?.(Math.min(i + REQUESTS_PER_BATCH, ranges.length), ranges.length);
    if (i + REQUESTS_PER_BATCH < ranges.length) await sleep(gapMs);
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}
