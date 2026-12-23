'use client';

import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api';
import { MAX_RISK_PCT, positionSize } from '@/lib/sizing';
import type { SizingContext } from '@/types/api';
import { Card, Stat, btnGhost, btnPrimary, fmtMoney, inputCls } from './ui';

export type SizePrefill = { symbol: string; units: number; stopPips: number; riskAmount: number };

export default function SizeCalculator({ onUse }: { onUse: (p: SizePrefill) => void }) {
  const [symbol, setSymbol] = useState('EURUSD');
  const [ctx, setCtx] = useState<SizingContext | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [riskPct, setRiskPct] = useState('0.5');
  const [stopPips, setStopPips] = useState('20');

  const load = useCallback(async (sym: string) => {
    setLoading(true);
    setError(null);
    try {
      setCtx(await apiFetch<SizingContext>('position-size', { method: 'POST', body: { symbol: sym } }));
    } catch (err) {
      setCtx(null);
      setError(err instanceof Error ? err.message : 'Could not load pip value');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load('EURUSD');
  }, [load]);

  const result = ctx
    ? positionSize({
        balance: ctx.balance,
        riskPct: Number(riskPct),
        stopPips: Number(stopPips),
        pipValuePerUnit: ctx.pipValuePerUnit,
        minUnits: ctx.minUnits,
        maxUnits: ctx.maxUnits,
        stepUnits: ctx.stepUnits,
      })
    : null;

  return (
    <Card
      title="Position-size calculator"
      subtitle="Fixes how much you lose if the stop is hit, so no single trade can hurt the account."
    >
      <div className="space-y-5 p-5">
        <div className="grid gap-4 sm:grid-cols-4">
          <label className="space-y-1 text-xs text-slate-400">
            Pair
            <input className={inputCls} value={symbol} onChange={(e) => setSymbol(e.target.value.toUpperCase())} />
          </label>
          <label className="space-y-1 text-xs text-slate-400">
            Risk per trade (%) · max {MAX_RISK_PCT}
            <input className={inputCls} inputMode="decimal" value={riskPct} onChange={(e) => setRiskPct(e.target.value)} />
          </label>
          <label className="space-y-1 text-xs text-slate-400">
            Stop distance (pips)
            <input className={inputCls} inputMode="decimal" value={stopPips} onChange={(e) => setStopPips(e.target.value)} />
          </label>
          <div className="flex items-end">
            <button className={btnGhost} disabled={loading} onClick={() => void load(symbol)}>
              {loading ? 'Loading…' : 'Load pair'}
            </button>
          </div>
        </div>

        {error && (
          <p role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-200">
            {error}
          </p>
        )}

        {ctx && result && !result.ok && (
          <p role="alert" className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-200">
            {result.reason}
          </p>
        )}

        {ctx && result?.ok && (
          <>
            <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
              <Stat label="Trade size" value={`${fmtMoney(result.units, 0)} units`} sub={`${result.lots.toFixed(2)} standard lots`} />
              <Stat
                label="You lose if stopped out"
                value={`${fmtMoney(result.riskAmount)} ${ctx.currency}`}
                tone="text-rose-300"
                sub={`${result.riskPctActual.toFixed(2)}% of balance (target ${fmtMoney(result.targetRisk)})`}
              />
              <Stat label="Account balance" value={`${fmtMoney(ctx.balance)} ${ctx.currency}`} />
              <Stat
                label="1 pip on 1,000 units"
                value={`${(ctx.pipValuePerUnit * 1000).toFixed(4)} ${ctx.currency}`}
                sub={ctx.conversion}
              />
            </div>
            <button
              className={btnPrimary}
              onClick={() =>
                onUse({ symbol: ctx.symbol, units: result.units, stopPips: Number(stopPips), riskAmount: result.riskAmount })
              }
            >
              Use this size in the journal
            </button>
          </>
        )}
      </div>
    </Card>
  );
}
