import type { JournalEntry } from '@/types/api';

export interface SetupStats {
  setup: string;
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  netPips: number;
  /** Total result in R, where 1R = the stop distance risked on the trade. */
  totalR: number;
  expectancyR: number;
  profitFactor: number | null;
}

function summarize(setup: string, closed: JournalEntry[]): SetupStats {
  let wins = 0;
  let losses = 0;
  let grossWin = 0;
  let grossLoss = 0;
  let totalR = 0;
  for (const e of closed) {
    const pips = e.result_pips ?? 0;
    totalR += pips / e.stop_loss_pips;
    if (pips > 0) {
      wins++;
      grossWin += pips;
    } else if (pips < 0) {
      losses++;
      grossLoss += -pips;
    }
  }
  const trades = closed.length;
  return {
    setup,
    trades,
    wins,
    losses,
    winRate: trades ? (wins / trades) * 100 : 0,
    netPips: grossWin - grossLoss,
    totalR,
    expectancyR: trades ? totalR / trades : 0,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : null,
  };
}

export function computeStats(entries: JournalEntry[]): { overall: SetupStats; bySetup: SetupStats[] } {
  const closed = entries.filter((e) => e.outcome !== 'open' && e.result_pips !== null);
  const groups = new Map<string, JournalEntry[]>();
  for (const e of closed) groups.set(e.setup, [...(groups.get(e.setup) ?? []), e]);
  const bySetup = [...groups.entries()]
    .map(([setup, list]) => summarize(setup, list))
    .sort((a, b) => b.trades - a.trades);
  return { overall: summarize('All trades', closed), bySetup };
}
