/**
 * Daily summary (2026-12-19, intelligence upgrade): what the bot did today
 * and what it skipped, and why. Pure functions — the Netlify function
 * (netlify/functions/daily-summary.mts) fetches the rows, this module
 * turns them into the summary, and components/DailySummary.tsx renders it.
 *
 * Skip reasons come from the strategy's `last_run_status`, which the live
 * scan already writes every cycle (mandate_wait / mandate_order / error
 * strings). Nothing new is recorded; this only categorises what is there.
 * A status the categoriser does not recognise is reported as 'other' with
 * the raw text, never silently dropped or reworded into a nicer reason.
 */
import { lagosDayKey, lagosParts } from '../netlify/lib/two-strategies';
import type { Trade } from '../types/trading';

export type SkipCategory =
  | 'traded'
  | 'spread'
  | 'news'
  | 'quality'
  | 'direction'
  | 'counter-trend'
  | 'level'
  | 'guardrail'
  | 'no-setup'
  | 'error'
  | 'idle'
  | 'other';

export interface SkipInfo {
  category: SkipCategory;
  /** Short label for the table. */
  label: string;
  /** The raw run status (or the parsed reason) for the detail line. */
  detail: string;
}

const CATEGORY_LABELS: Record<SkipCategory, string> = {
  traded: 'Traded',
  spread: 'Skipped — spread',
  news: 'Skipped — news',
  quality: 'Skipped — quality',
  direction: 'Skipped — direction',
  'counter-trend': 'Skipped — counter-trend',
  level: 'Skipped — support/resistance',
  guardrail: 'Skipped — guardrail',
  'no-setup': 'No setup',
  error: 'Error',
  idle: 'No run yet',
  other: 'Skipped — other',
};

/**
 * Categorise one strategy's last run status. Order matters: an order
 * placed is 'traded' even when the status also mentions management; a
 * spread refusal is 'spread' even when it also names a guardrail.
 */
export function categorizeSkip(status: string | null | undefined): SkipInfo {
  const raw = (status ?? '').trim();
  if (!raw) return { category: 'idle', label: CATEGORY_LABELS.idle, detail: 'No run recorded yet today.' };
  const lower = raw.toLowerCase();
  if (lower.startsWith('mandate_order')) {
    return { category: 'traded', label: CATEGORY_LABELS.traded, detail: raw };
  }
  if (/spread/.test(lower)) {
    return { category: 'spread', label: CATEGORY_LABELS.spread, detail: raw.replace(/^mandate_wait:\s*/i, '') };
  }
  if (/blackout|news/.test(lower)) {
    return { category: 'news', label: CATEGORY_LABELS.news, detail: raw.replace(/^mandate_wait:\s*/i, '') };
  }
  if (/quality/.test(lower)) {
    return { category: 'quality', label: CATEGORY_LABELS.quality, detail: raw.replace(/^mandate_wait:\s*/i, '') };
  }
  // HARD RULE (Isaac, 2026-12-19): never counter-trend. Checked before
  // the generic direction bucket so the summary names it exactly.
  if (/counter-trend|counter trend/.test(lower)) {
    return { category: 'counter-trend', label: CATEGORY_LABELS['counter-trend'], detail: raw.replace(/^mandate_wait:\s*/i, '') };
  }
  if (/direction|htf/.test(lower)) {
    return { category: 'direction', label: CATEGORY_LABELS.direction, detail: raw.replace(/^mandate_wait:\s*/i, '') };
  }
  // Support/resistance: the WAIT reason names the level and its distance,
  // so the detail line says exactly which level killed the setup.
  if (/support|resistance|level/.test(lower)) {
    return { category: 'level', label: CATEGORY_LABELS.level, detail: raw.replace(/^mandate_wait:\s*/i, '') };
  }
  if (/loss streak|drawdown|usd direction|profit lock|loss cap|usd-direction/.test(lower)) {
    return { category: 'guardrail', label: CATEGORY_LABELS.guardrail, detail: raw.replace(/^mandate_wait:\s*/i, '') };
  }
  if (/error/.test(lower)) {
    return { category: 'error', label: CATEGORY_LABELS.error, detail: raw };
  }
  if (lower.startsWith('mandate_wait')) {
    return { category: 'no-setup', label: CATEGORY_LABELS['no-setup'], detail: raw.replace(/^mandate_wait:\s*/i, '') };
  }
  if (/pipeline_gate|locked|deferred/.test(lower)) {
    return { category: 'other', label: CATEGORY_LABELS.other, detail: raw };
  }
  return { category: 'other', label: CATEGORY_LABELS.other, detail: raw };
}

export interface DayTradeStats {
  trades: number;
  wins: number;
  losses: number;
  realisedPnlUsd: number;
  openCount: number;
}

/**
 * Today's closed-trade stats from ct_trades rows. A trade counts for a
 * Lagos day by its closed_at; open positions are counted separately.
 * Rows with a null pnl are counted as trades but contribute USD 0.
 */
export function summarizeDay(trades: Trade[], now: number): DayTradeStats {
  const today = lagosDayKey(now);
  let closed = 0;
  let wins = 0;
  let losses = 0;
  let realised = 0;
  let openCount = 0;
  for (const t of trades) {
    if (t.status === 'open' || t.status === 'pending') {
      openCount++;
      continue;
    }
    if (t.status !== 'closed' || !t.closed_at) continue;
    if (lagosDayKey(Date.parse(t.closed_at)) !== today) continue;
    closed++;
    const pnl = t.pnl ?? 0;
    realised += pnl;
    if (pnl > 0) wins++;
    else if (pnl < 0) losses++;
  }
  return {
    trades: closed,
    wins,
    losses,
    realisedPnlUsd: Math.round(realised * 100) / 100,
    openCount,
  };
}

/** Lagos date label for "today", e.g. "Sat 2026-12-19". */
export function lagosTodayLabel(now: number): string {
  const p = lagosParts(now);
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][p.weekday] ?? '';
  return `${weekday} ${p.year}-${String(p.month + 1).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

export interface StrategyDayRow {
  id: string;
  name: string;
  symbol: string;
  isRunning: boolean;
  skip: SkipInfo;
  /** Pair bias from the calendar feed (-1..1), or null when the calendar was unavailable. */
  biasScore: number | null;
}

export interface DailySummaryData {
  dateLabel: string;
  environment: string;
  balance: number | null;
  equity: number | null;
  currency: string;
  stats: DayTradeStats;
  strategies: StrategyDayRow[];
  /**
   * Honest note about surprise bias: neutral while the free calendar feed
   * carries no actuals (see netlify/lib/fundamentals.ts). The function
   * fills this in; the UI shows it verbatim.
   */
  biasNote: string;
}
