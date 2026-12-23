'use client';

import { useCallback, useEffect, useState } from 'react';
import { apiFetch, ApiError } from '@/lib/api';
import type { AccountSnapshot } from '@/types/api';
import {
  Card, Empty, SidePill, Stat, Th, btnGhost, btnPrimary,
  fmtDateTime, fmtMoney, fmtPrice, fmtSigned, pnlTone,
} from './ui';

type State = 'loading' | 'ready' | 'not_connected' | 'error';
const POLL_MS = 30_000;

export default function AccountOverview({ onConnect }: { onConnect: () => void }) {
  const [snap, setSnap] = useState<AccountSnapshot | null>(null);
  const [state, setState] = useState<State>('loading');
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      setSnap(await apiFetch<AccountSnapshot>('account'));
      setState('ready');
      setError(null);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'not_connected') setState('not_connected');
      else {
        setError(err instanceof Error ? err.message : 'Failed to load account');
        setState((prev) => (prev === 'ready' ? 'ready' : 'error'));
      }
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

  if (state === 'loading') {
    return (
      <div className="space-y-6">
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="h-28 animate-pulse rounded-2xl border border-slate-800 bg-slate-900/60" />
          ))}
        </div>
        <div className="h-64 animate-pulse rounded-2xl border border-slate-800 bg-slate-900/60" />
      </div>
    );
  }

  if (state === 'not_connected') {
    return (
      <Card>
        <Empty
          title="Connect your cTrader account"
          hint="Link your Pepperstone cTrader account to see your balance, equity, open positions and trade history here."
          action={<button className={btnPrimary} onClick={onConnect}>Connect account</button>}
        />
      </Card>
    );
  }

  if (state === 'error' || !snap) {
    return (
      <Card>
        <Empty
          title="Couldn't load your account"
          hint={error ?? 'Unknown error'}
          action={<button className={btnGhost} onClick={() => void load()}>Try again</button>}
        />
      </Card>
    );
  }

  const { account: a, positions, history } = snap;
  const cur = a.currency ? ` ${a.currency}` : '';

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-slate-400">
          {a.broker ?? 'cTrader'} · account {a.login ?? '—'}
          {a.leverage ? ` · 1:${Math.round(a.leverage)}` : ''}
          <span className="text-slate-600"> · updated {fmtDateTime(snap.fetchedAt)}</span>
        </p>
        <button className={btnGhost} onClick={() => void load()} disabled={refreshing}>
          {refreshing ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>

      {error && (
        <div role="alert" className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-2 text-sm text-amber-200">
          Showing the last good data. Latest refresh failed: {error}
        </div>
      )}

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat label="Balance" value={fmtMoney(a.balance)} sub={a.currency || undefined} />
        <Stat label="Equity" value={fmtMoney(a.equity)} sub={a.equity === null ? 'unavailable' : a.currency || undefined} />
        <Stat
          label="Open P&L"
          value={fmtSigned(a.unrealizedPnl)}
          tone={pnlTone(a.unrealizedPnl)}
          sub={`${positions.length} open position${positions.length === 1 ? '' : 's'}`}
        />
        <Stat
          label="Free margin"
          value={fmtMoney(a.freeMargin)}
          sub={a.marginLevel === null ? 'No margin in use' : `Margin level ${a.marginLevel.toFixed(0)}%`}
        />
      </div>

      <Card title="Open positions" subtitle="Live from your cTrader account">
        {positions.length === 0 ? (
          <Empty title="No open positions" hint="Positions you hold at the broker will appear here." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="border-b border-slate-800">
                <tr>
                  <Th>Symbol</Th><Th>Side</Th><Th right>Units</Th><Th right>Entry</Th>
                  <Th right>SL</Th><Th right>TP</Th><Th right>Swap</Th><Th right>P&amp;L{cur}</Th><Th>Opened</Th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {positions.map((p) => (
                  <tr key={p.positionId} className="hover:bg-slate-800/30">
                    <td className="px-5 py-3 font-medium">{p.symbol}</td>
                    <td className="px-5 py-3"><SidePill side={p.side} /></td>
                    <td className="px-5 py-3 text-right tabular-nums">{fmtMoney(p.volumeUnits, 0)}</td>
                    <td className="px-5 py-3 text-right tabular-nums">{fmtPrice(p.entryPrice)}</td>
                    <td className="px-5 py-3 text-right tabular-nums text-slate-400">{fmtPrice(p.stopLoss)}</td>
                    <td className="px-5 py-3 text-right tabular-nums text-slate-400">{fmtPrice(p.takeProfit)}</td>
                    <td className="px-5 py-3 text-right tabular-nums text-slate-400">{fmtMoney(p.swap)}</td>
                    <td className={`px-5 py-3 text-right font-medium tabular-nums ${pnlTone(p.unrealizedPnl)}`}>
                      {fmtSigned(p.unrealizedPnl)}
                    </td>
                    <td className="px-5 py-3 whitespace-nowrap text-slate-400">{fmtDateTime(p.openedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card
        title="Closed trades · last 14 days"
        action={<span className={`text-sm font-semibold tabular-nums ${pnlTone(snap.realizedPnl14d)}`}>{fmtSigned(snap.realizedPnl14d)}{cur}</span>}
      >
        {history.length === 0 ? (
          <Empty title="No closed trades in the last 14 days" />
        ) : (
          <div className="max-h-[28rem] overflow-auto">
            <table className="w-full text-sm">
              <thead className="sticky top-0 border-b border-slate-800 bg-slate-900">
                <tr>
                  <Th>Closed</Th><Th>Symbol</Th><Th>Side</Th><Th right>Units</Th>
                  <Th right>Entry</Th><Th right>Exit</Th><Th right>Net P&amp;L</Th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {history.map((d, i) => (
                  <tr key={`${d.positionId}-${i}`} className="hover:bg-slate-800/30">
                    <td className="px-5 py-3 whitespace-nowrap text-slate-400">{fmtDateTime(d.closedAt)}</td>
                    <td className="px-5 py-3 font-medium">{d.symbol}</td>
                    <td className="px-5 py-3"><SidePill side={d.side} /></td>
                    <td className="px-5 py-3 text-right tabular-nums">{fmtMoney(d.volumeUnits, 0)}</td>
                    <td className="px-5 py-3 text-right tabular-nums text-slate-400">{fmtPrice(d.entryPrice)}</td>
                    <td className="px-5 py-3 text-right tabular-nums text-slate-400">{fmtPrice(d.exitPrice)}</td>
                    <td className={`px-5 py-3 text-right font-medium tabular-nums ${pnlTone(d.pnl)}`}>{fmtSigned(d.pnl)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
