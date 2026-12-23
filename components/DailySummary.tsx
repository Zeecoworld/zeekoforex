'use client';

import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api';
import type { DailySummaryData } from '@/lib/daily-summary';
import { Card, Empty, Stat, btnGhost, fmtMoney, fmtSigned } from './ui';

const POLL_MS = 60_000;

/**
 * Daily summary (intelligence upgrade): today (Lagos day) at a glance —
 * trades taken, wins/losses, realised P/L, balance/equity, and per
 * strategy what the bot skipped and why. Read-only; refreshes every
 * minute while visible. Skip reasons come from each strategy's last run
 * status, categorised in lib/daily-summary.ts — a reason the categoriser
 * does not recognise is shown verbatim as "other", never hidden.
 */
export default function DailySummary() {
  const [data, setData] = useState<DailySummaryData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      setData(await apiFetch<DailySummaryData>('daily-summary'));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the daily summary.');
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, POLL_MS);
    return () => clearInterval(id);
  }, [load]);

  if (!data && !error) {
    return <div className="h-40 animate-pulse rounded-2xl border border-slate-800 bg-slate-900/60" />;
  }

  if (error || !data) {
    return (
      <Card title="Daily summary">
        <Empty
          title="Couldn't load today's summary"
          hint={error ?? 'Unknown error'}
          action={<button className={btnGhost} onClick={() => void load()}>Try again</button>}
        />
      </Card>
    );
  }

  const pnlTone = data.stats.realisedPnlUsd > 0 ? 'text-emerald-300' : data.stats.realisedPnlUsd < 0 ? 'text-rose-300' : undefined;
  return (
    <Card
      title={`Daily summary — ${data.dateLabel} (${data.environment})`}
      subtitle="Trades taken today, wins/losses, realised P/L, balance/equity, and what each strategy skipped and why."
      action={<button className={btnGhost} disabled={refreshing} onClick={() => void load()}>{refreshing ? 'Refreshing…' : 'Refresh'}</button>}
    >
      <div className="space-y-4 p-5">
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          <Stat label="Trades today" value={String(data.stats.trades)} sub={`${data.stats.wins} wins · ${data.stats.losses} losses · ${data.stats.openCount} open`} />
          <Stat label="Realised P/L today" value={`${fmtSigned(data.stats.realisedPnlUsd)} ${data.currency}`} tone={pnlTone} sub="USD 50/day is a target, not a guarantee" />
          <Stat label="Balance" value={`${fmtMoney(data.balance)} ${data.currency}`} sub="from the broker" />
          <Stat label="Equity" value={`${fmtMoney(data.equity)} ${data.currency}`} sub="balance + unrealised P/L" />
        </div>

        {data.strategies.length === 0 ? (
          <p className="text-sm text-slate-400">No strategies yet. Write rules in the Research pipeline, backtest them once, and create a demo strategy from a PASS.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase tracking-wider text-slate-500">
                  <th className="py-2 pr-4">Strategy</th><th className="py-2 pr-4">Pair</th><th className="py-2 pr-4">Status</th><th className="py-2 pr-4">Bias</th><th className="py-2">Why skipped / last run</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {data.strategies.map((s) => (
                  <tr key={s.id}>
                    <td className="py-2 pr-4 font-medium">{s.name}{!s.isRunning ? <span className="ml-2 text-xs font-normal text-slate-500">(off)</span> : ''}</td>
                    <td className="py-2 pr-4 text-slate-400">{s.symbol}</td>
                    <td className="py-2 pr-4 text-slate-400">{s.skip.label}</td>
                    <td className="py-2 pr-4 text-slate-400">{s.biasScore === null ? '—' : s.biasScore > 0 ? `+${s.biasScore.toFixed(2)}` : s.biasScore.toFixed(2)}</td>
                    <td className="py-2 text-xs text-slate-400">{s.skip.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <p className="text-xs text-slate-500">{data.biasNote}</p>
        <p className="text-xs text-slate-500">
          A skipped setup is normal: the bot only trades when direction, quality, levels, spread, news and guardrails all agree.
          Most days end with more skips than trades — that is the strict mandate working, not the bot being broken.
        </p>
      </div>
    </Card>
  );
}
