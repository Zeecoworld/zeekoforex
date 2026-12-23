'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { RealtimePostgresChangesPayload } from '@supabase/supabase-js';
import { getSupabaseBrowserClient } from '@/lib/supabase/browser';
import { apiFetch } from '@/lib/api';
import type { BrokerStatus } from '@/types/api';
import type { StrategyConfig, Trade } from '@/types/trading';
import AccountOverview from './AccountOverview';
import ConnectionPanel from './ConnectionPanel';
import DailySummary from './DailySummary';
import StrategiesPanel from './StrategiesPanel';
import TradeDesk from './TradeDesk';
import TradesPanel from './TradesPanel';

type FeedStatus = 'connecting' | 'live' | 'disconnected';
type Tab = 'overview' | 'strategies' | 'desk' | 'trades' | 'connection';

const MAX_TRADES = 100;
const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'overview', label: 'Overview' },
  { id: 'strategies', label: 'Strategies' },
  { id: 'desk', label: 'Trade desk' },
  { id: 'trades', label: 'Bot trades' },
  { id: 'connection', label: 'Connection' },
];

export default function TradingDashboard() {
  const supabase = useMemo(() => getSupabaseBrowserClient(), []);

  const [tab, setTab] = useState<Tab>('overview');
  const [strategies, setStrategies] = useState<StrategyConfig[]>([]);
  const [trades, setTrades] = useState<Trade[]>([]);
  const [feed, setFeed] = useState<FeedStatus>('connecting');
  const [error, setError] = useState<string | null>(null);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(new Set());
  const [status, setStatus] = useState<BrokerStatus | null>(null);
  const [statusKey, setStatusKey] = useState(0);

  const setBusy = useCallback((id: string, busy: boolean) => {
    setBusyIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  // Broker connection status (also tells us demo vs live mode).
  useEffect(() => {
    let cancelled = false;
    apiFetch<BrokerStatus>('broker')
      .then((s) => {
        if (cancelled) return;
        setStatus(s);
        if (!s.configured) setTab((t) => (t === 'overview' ? 'connection' : t));
      })
      .catch(() => undefined); // overview/connection panels surface their own errors
    return () => {
      cancelled = true;
    };
  }, [statusKey]);

  const load = useCallback(async () => {
    const [s, t] = await Promise.all([
      supabase.from('ct_strategy_configs').select('*').order('created_at', { ascending: true }),
      supabase.from('ct_trades').select('*').order('created_at', { ascending: false }).limit(MAX_TRADES),
    ]);
    if (s.error || t.error) {
      setError(s.error?.message ?? t.error?.message ?? 'Failed to load data');
    } else {
      setStrategies((s.data ?? []) as StrategyConfig[]);
      setTrades((t.data ?? []) as Trade[]);
      setError(null);
    }
  }, [supabase]);

  useEffect(() => {
    const onTrade = (payload: RealtimePostgresChangesPayload<Trade>) => {
      setTrades((prev) => {
        switch (payload.eventType) {
          case 'INSERT':
            return [payload.new, ...prev.filter((t) => t.id !== payload.new.id)].slice(0, MAX_TRADES);
          case 'UPDATE':
            return prev.some((t) => t.id === payload.new.id)
              ? prev.map((t) => (t.id === payload.new.id ? payload.new : t))
              : [payload.new, ...prev].slice(0, MAX_TRADES);
          case 'DELETE':
            return prev.filter((t) => t.id !== payload.old.id);
          default:
            return prev;
        }
      });
    };

    const onStrategy = (payload: RealtimePostgresChangesPayload<StrategyConfig>) => {
      setStrategies((prev) => {
        switch (payload.eventType) {
          case 'INSERT':
            return prev.some((s) => s.id === payload.new.id) ? prev : [...prev, payload.new];
          case 'UPDATE':
            return prev.map((s) => (s.id === payload.new.id ? payload.new : s));
          case 'DELETE':
            return prev.filter((s) => s.id !== payload.old.id);
          default:
            return prev;
        }
      });
    };

    const channel = supabase
      .channel('trading-dashboard')
      .on<Trade>('postgres_changes', { event: '*', schema: 'public', table: 'ct_trades' }, onTrade)
      .on<StrategyConfig>('postgres_changes', { event: '*', schema: 'public', table: 'ct_strategy_configs' }, onStrategy)
      .subscribe((s) => {
        if (s === 'SUBSCRIBED') {
          setFeed('live');
          void load(); // refetch after every (re)connect so nothing is missed
        } else if (s === 'CLOSED' || s === 'CHANNEL_ERROR' || s === 'TIMED_OUT') {
          setFeed('disconnected');
        } else {
          setFeed('connecting');
        }
      });

    return () => {
      void supabase.removeChannel(channel);
    };
  }, [supabase, load]);

  const toggle = useCallback(
    async (strategy: StrategyConfig, next: boolean) => {
      setBusy(strategy.id, true);
      setStrategies((prev) => prev.map((s) => (s.id === strategy.id ? { ...s, is_running: next } : s)));
      const { error: updateError } = await supabase
        .from('ct_strategy_configs')
        .update({ is_running: next })
        .eq('id', strategy.id);
      if (updateError) {
        setStrategies((prev) => prev.map((s) => (s.id === strategy.id ? { ...s, is_running: !next } : s)));
        setError(`Could not update "${strategy.name}": ${updateError.message}`);
      } else {
        setError(null);
      }
      setBusy(strategy.id, false);
    },
    [supabase, setBusy],
  );

  const stopAll = useCallback(async () => {
    const { error: stopError } = await supabase.from('ct_strategy_configs').update({ is_running: false }).eq('is_running', true);
    if (stopError) setError(`Stop all failed: ${stopError.message}`);
    else {
      setStrategies((prev) => prev.map((s) => ({ ...s, is_running: false })));
      setError(null);
    }
  }, [supabase]);

  const runningCount = strategies.filter((s) => s.is_running).length;
  const isLive = status?.environment === 'live';

  return (
    <div className="min-h-screen">
      {isLive && (
        <div className="bg-rose-600 px-4 py-1.5 text-center text-xs font-semibold tracking-wide text-white">
          LIVE TRADING MODE. Real money is at risk.
        </div>
      )}

      <header className="sticky top-0 z-10 border-b border-slate-800 bg-slate-950/80 backdrop-blur">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="grid h-9 w-9 place-items-center rounded-xl bg-gradient-to-br from-emerald-400 to-teal-600 text-sm font-bold text-slate-950">
              cT
            </div>
            <div>
              <h1 className="text-sm font-semibold leading-tight">Trading Bot</h1>
              <p className="flex items-center gap-2 text-xs text-slate-500">
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    feed === 'live' ? 'bg-emerald-400' : feed === 'connecting' ? 'bg-amber-400' : 'bg-rose-400'
                  }`}
                />
                {feed === 'live' ? 'Live feed' : feed === 'connecting' ? 'Connecting' : 'Reconnecting'}
                {status && (
                  <span className={`rounded px-1.5 py-0.5 font-semibold ${isLive ? 'bg-rose-500/20 text-rose-300' : 'bg-sky-500/20 text-sky-300'}`}>
                    {status.environment.toUpperCase()}
                  </span>
                )}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <span className="hidden text-xs text-slate-500 sm:inline">{runningCount} running</span>
            <button
              type="button"
              onClick={() => void stopAll()}
              disabled={runningCount === 0}
              className="rounded-lg bg-rose-600/90 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-rose-500 disabled:opacity-30"
            >
              Stop all
            </button>
            <button
              type="button"
              onClick={() => void supabase.auth.signOut()}
              className="text-xs text-slate-500 underline-offset-2 hover:text-slate-300 hover:underline"
            >
              Sign out
            </button>
          </div>
        </div>

        <nav className="mx-auto flex max-w-6xl gap-1 overflow-x-auto px-4 sm:px-6" aria-label="Sections">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              aria-current={tab === t.id ? 'page' : undefined}
              className={`whitespace-nowrap border-b-2 px-4 py-2.5 text-sm font-medium transition ${
                tab === t.id
                  ? 'border-emerald-400 text-slate-50'
                  : 'border-transparent text-slate-500 hover:text-slate-300'
              }`}
            >
              {t.label}
            </button>
          ))}
        </nav>
      </header>

      <main className="mx-auto max-w-6xl space-y-6 px-4 py-6 sm:px-6">
        {error && (
          <div role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-2 text-sm text-rose-200">
            {error}
          </div>
        )}

        {tab === 'overview' && (
          <>
            <DailySummary />
            <AccountOverview key={statusKey} onConnect={() => setTab('connection')} />
          </>
        )}
        {tab === 'strategies' && <StrategiesPanel strategies={strategies} busyIds={busyIds} onToggle={(s, n) => void toggle(s, n)} />}
        {tab === 'desk' && <TradeDesk />}
        {tab === 'trades' && <TradesPanel trades={trades} />}
        {tab === 'connection' && <ConnectionPanel status={status} onChanged={() => setStatusKey((k) => k + 1)} />}
      </main>
    </div>
  );
}
