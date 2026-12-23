'use client';

import { useState } from 'react';
import { getSupabaseBrowserClient } from '@/lib/supabase/browser';
import type { StrategyConfig } from '@/types/trading';
import PipelinePanel from './PipelinePanel';
import { Card, Empty, btnPrimary, fmtDateTime } from './ui';

// Strategies are the 3 current strategies only, built in Research pipeline below from mandate
// rule sets whose backtest passed. They start switched off; turn one on to let
// the bot trade it (it checks every 5 minutes, scans every 30).

export default function StrategiesPanel({
  strategies,
  busyIds,
  onToggle,
}: {
  strategies: StrategyConfig[];
  busyIds: ReadonlySet<string>;
  onToggle: (s: StrategyConfig, next: boolean) => void;
}) {
  const supabase = getSupabaseBrowserClient();
  const [error, setError] = useState<string | null>(null);

  const remove = async (s: StrategyConfig) => {
    if (!window.confirm(`Delete "${s.name}"? Its trade history is kept.`)) return;
    const { error: delError } = await supabase.from('ct_strategy_configs').delete().eq('id', s.id);
    if (delError) setError(delError.message);
  };

  return (
    <div className="space-y-6">
      <Card
        title="Strategies"
        subtitle="3 strategies: London breakout (dead) + range mean reversion + trend pullback, built in Research pipeline below from mandate rules that passed the backtest. They start switched off; turn one on to let the bot trade it (it checks every 5 minutes)."
      >
        {error && (
          <p role="alert" className="mx-5 mt-4 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-200">
            {error}
          </p>
        )}

        {strategies.length === 0 ? (
          <Empty title="No strategies yet" hint="Write strategy rules in Research pipeline below, run the backtest, and create a demo strategy from a PASS." />
        ) : (
          <ul className="divide-y divide-slate-800/70">
            {strategies.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
                <div className="min-w-0 flex-1">
                  <p className="flex items-center gap-2 font-medium">
                    {s.name}
                    <span className="rounded-md bg-slate-800 px-2 py-0.5 text-xs font-normal text-slate-300">{s.symbol} · {s.timeframe}</span>
                    <span className="rounded-md bg-teal-500/15 px-2 py-0.5 text-xs font-medium text-teal-300">MODEL A/B</span>
                    {!s.rule_set_id && (
                      <span className="rounded-md bg-rose-500/15 px-2 py-0.5 text-xs font-medium text-rose-300">BLOCKED: no backtested rules</span>
                    )}
                  </p>
                  <p className="mt-1 text-xs text-slate-500">
                    {s.lot_size_units} units · mandate USD risk caps · max {s.max_open_positions} open
                  </p>
                  <p className="mt-0.5 truncate text-xs text-slate-500">
                    Last run {fmtDateTime(s.last_run_at)}{s.last_run_status ? ` · ${s.last_run_status}` : ''}
                  </p>
                </div>
                <div className="flex items-center gap-4">
                  <button
                    type="button"
                    className="text-xs text-slate-500 hover:text-rose-300"
                    onClick={() => void remove(s)}
                  >
                    Delete
                  </button>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={s.is_running}
                    aria-label={`${s.is_running ? 'Stop' : 'Start'} ${s.name}`}
                    disabled={busyIds.has(s.id)}
                    onClick={() => onToggle(s, !s.is_running)}
                    className={`relative h-7 w-12 shrink-0 rounded-full transition-colors disabled:opacity-50 ${
                      s.is_running ? 'bg-emerald-500' : 'bg-slate-700'
                    }`}
                  >
                    <span
                      className={`absolute top-1 h-5 w-5 rounded-full bg-white shadow transition-transform ${
                        s.is_running ? 'translate-x-6' : 'translate-x-1'
                      }`}
                    />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <PipelinePanel strategies={strategies} />
    </div>
  );
}
