'use client';

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { getSupabaseBrowserClient } from '@/lib/supabase/browser';
import { computeStats } from '@/lib/journal-stats';
import type { JournalEntry } from '@/types/api';
import type { TradeSide } from '@/types/trading';
import type { SizePrefill } from './SizeCalculator';
import { Card, Empty, SidePill, Stat, Th, btnGhost, btnPrimary, fmtDateTime, fmtSigned, inputCls, pnlTone } from './ui';

const DEFAULT_SETUPS = ['London breakout', 'Mean reversion', 'other'];
const MIN_TRADES_TO_TRUST = 30;

type Form = {
  symbol: string;
  side: TradeSide;
  setup: string;
  entryPrice: string;
  stopPips: string;
  tpPips: string;
  units: string;
  notes: string;
};
const EMPTY: Form = { symbol: 'EURUSD', side: 'BUY', setup: '', entryPrice: '', stopPips: '20', tpPips: '', units: '1000', notes: '' };

export default function Journal({ prefill }: { prefill: SizePrefill | null }) {
  const supabase = useMemo(() => getSupabaseBrowserClient(), []);
  const [entries, setEntries] = useState<JournalEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<Form>(EMPTY);
  const [riskAmount, setRiskAmount] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [closingId, setClosingId] = useState<string | null>(null);
  const [closePips, setClosePips] = useState('');

  const set = <K extends keyof Form>(key: K, value: Form[K]) => setForm((f) => ({ ...f, [key]: value }));

  const load = useCallback(async () => {
    const { data, error: loadError } = await supabase
      .from('ct_journal_entries')
      .select('*')
      .order('opened_at', { ascending: false })
      .limit(200);
    if (loadError) {
      setError(
        loadError.code === 'PGRST205' || /schema cache|does not exist/i.test(loadError.message)
          ? `The journal table was not found (${loadError.message}). Run the journal SQL in Supabase, then refresh.`
          : `Could not load the journal: ${loadError.message}`,
      );
    } else {
      setEntries((data ?? []) as JournalEntry[]);
      setError(null);
    }
    setLoading(false);
  }, [supabase]);

  useEffect(() => {
    void load();
  }, [load]);

  // The calculator can hand over symbol, size and stop.
  useEffect(() => {
    if (!prefill) return;
    setForm((f) => ({ ...f, symbol: prefill.symbol, units: String(prefill.units), stopPips: String(prefill.stopPips) }));
    setRiskAmount(prefill.riskAmount);
  }, [prefill]);

  const add = async (e: FormEvent) => {
    e.preventDefault();
    const stop = Number(form.stopPips);
    const units = Number(form.units);
    if (!(stop > 0)) return setError('Stop distance must be greater than 0.');
    if (!Number.isInteger(units) || units <= 0) return setError('Units must be a positive whole number.');
    const symbol = form.symbol.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    if (!symbol) return setError('Enter a pair.');

    setSaving(true);
    const { data: auth } = await supabase.auth.getUser();
    if (!auth.user) {
      setSaving(false);
      return setError('Please sign in again.');
    }
    const { data, error: insertError } = await supabase
      .from('ct_journal_entries')
      .insert({
        user_id: auth.user.id,
        symbol,
        side: form.side,
        setup: form.setup.trim().toLowerCase() || 'untagged',
        entry_price: form.entryPrice ? Number(form.entryPrice) : null,
        stop_loss_pips: stop,
        take_profit_pips: form.tpPips ? Number(form.tpPips) : null,
        units,
        risk_amount: riskAmount,
        notes: form.notes.trim() || null,
      })
      .select('*')
      .single();
    setSaving(false);
    if (insertError || !data) return setError(insertError?.message ?? 'Could not save the trade.');
    setEntries((prev) => [data as JournalEntry, ...prev]);
    setForm((f) => ({ ...EMPTY, symbol: f.symbol, setup: f.setup }));
    setRiskAmount(null);
    setError(null);
  };

  const closeEntry = async (entry: JournalEntry) => {
    const pips = Number(closePips);
    if (closePips.trim() === '' || !Number.isFinite(pips)) return setError('Enter the result in pips (negative for a loss).');
    const { data, error: updateError } = await supabase
      .from('ct_journal_entries')
      .update({
        outcome: pips > 0 ? 'win' : pips < 0 ? 'loss' : 'breakeven',
        result_pips: pips,
        closed_at: new Date().toISOString(),
      })
      .eq('id', entry.id)
      .select('*')
      .single();
    if (updateError || !data) return setError(updateError?.message ?? 'Could not close the trade.');
    setEntries((prev) => prev.map((x) => (x.id === entry.id ? (data as JournalEntry) : x)));
    setClosingId(null);
    setClosePips('');
    setError(null);
  };

  const remove = async (entry: JournalEntry) => {
    if (!window.confirm(`Delete this ${entry.symbol} entry?`)) return;
    const { error: delError } = await supabase.from('ct_journal_entries').delete().eq('id', entry.id);
    if (delError) return setError(delError.message);
    setEntries((prev) => prev.filter((x) => x.id !== entry.id));
  };

  const { overall, bySetup } = useMemo(() => computeStats(entries), [entries]);
  const setupOptions = [...new Set([...DEFAULT_SETUPS, ...entries.map((e) => e.setup)])];

  return (
    <div className="space-y-6">
      <Card title="Trade journal" subtitle="Log each trade, then its result. After enough trades it shows which setups actually pay.">
        <form onSubmit={(e) => void add(e)} className="grid gap-4 p-5 sm:grid-cols-2 lg:grid-cols-4">
          <label className="space-y-1 text-xs text-slate-400">
            Pair
            <input className={inputCls} value={form.symbol} onChange={(e) => set('symbol', e.target.value)} />
          </label>
          <label className="space-y-1 text-xs text-slate-400">
            Side
            <select className={inputCls} value={form.side} onChange={(e) => set('side', e.target.value as TradeSide)}>
              <option>BUY</option>
              <option>SELL</option>
            </select>
          </label>
          <label className="space-y-1 text-xs text-slate-400">
            Setup (why this trade)
            <input className={inputCls} list="setups" value={form.setup} onChange={(e) => set('setup', e.target.value)} placeholder="e.g. pullback" />
            <datalist id="setups">{setupOptions.map((s) => <option key={s} value={s} />)}</datalist>
          </label>
          <label className="space-y-1 text-xs text-slate-400">
            Units
            <input className={inputCls} inputMode="numeric" value={form.units} onChange={(e) => set('units', e.target.value)} />
          </label>
          <label className="space-y-1 text-xs text-slate-400">
            Stop (pips)
            <input className={inputCls} inputMode="decimal" value={form.stopPips} onChange={(e) => set('stopPips', e.target.value)} />
          </label>
          <label className="space-y-1 text-xs text-slate-400">
            Target (pips, optional)
            <input className={inputCls} inputMode="decimal" value={form.tpPips} onChange={(e) => set('tpPips', e.target.value)} />
          </label>
          <label className="space-y-1 text-xs text-slate-400">
            Entry price (optional)
            <input className={inputCls} inputMode="decimal" value={form.entryPrice} onChange={(e) => set('entryPrice', e.target.value)} />
          </label>
          <div className="flex items-end">
            <button className={btnPrimary} disabled={saving}>{saving ? 'Saving…' : 'Log trade'}</button>
          </div>
          <label className="space-y-1 text-xs text-slate-400 sm:col-span-2 lg:col-span-4">
            Notes (optional)
            <input className={inputCls} value={form.notes} onChange={(e) => set('notes', e.target.value)} placeholder="What did you see? Why now?" />
          </label>
        </form>

        {error && (
          <p role="alert" className="mx-5 mb-5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-200">
            {error}
          </p>
        )}

        {loading ? (
          <p className="px-5 pb-5 text-sm text-slate-500">Loading…</p>
        ) : entries.length === 0 ? (
          <Empty title="No trades logged yet" hint="Log a trade before you place it, and its result after it closes." />
        ) : (
          <div className="overflow-x-auto border-t border-slate-800">
            <table className="w-full text-sm">
              <thead className="border-b border-slate-800">
                <tr>
                  <Th>Opened</Th><Th>Pair</Th><Th>Side</Th><Th>Setup</Th><Th right>Units</Th>
                  <Th right>Stop</Th><Th right>Result</Th><Th right>R</Th><Th />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {entries.map((en) => {
                  const r = en.result_pips === null ? null : en.result_pips / en.stop_loss_pips;
                  return (
                    <tr key={en.id} title={en.notes ?? undefined} className="hover:bg-slate-800/30">
                      <td className="px-5 py-3 whitespace-nowrap text-slate-400">{fmtDateTime(en.opened_at)}</td>
                      <td className="px-5 py-3 font-medium">{en.symbol}</td>
                      <td className="px-5 py-3"><SidePill side={en.side} /></td>
                      <td className="px-5 py-3 text-slate-400">{en.setup}</td>
                      <td className="px-5 py-3 text-right tabular-nums">{en.units}</td>
                      <td className="px-5 py-3 text-right tabular-nums text-slate-400">{en.stop_loss_pips}</td>
                      <td className={`px-5 py-3 text-right font-medium tabular-nums ${pnlTone(en.result_pips)}`}>
                        {en.outcome === 'open' ? <span className="text-sky-300">open</span> : `${fmtSigned(en.result_pips, 1)} pips`}
                      </td>
                      <td className={`px-5 py-3 text-right tabular-nums ${pnlTone(r)}`}>{r === null ? '—' : `${r > 0 ? '+' : ''}${r.toFixed(2)}R`}</td>
                      <td className="px-5 py-3 text-right whitespace-nowrap">
                        {en.outcome === 'open' && closingId !== en.id && (
                          <button className="text-xs text-emerald-400 hover:underline" onClick={() => { setClosingId(en.id); setClosePips(''); }}>
                            Close
                          </button>
                        )}
                        {closingId === en.id && (
                          <span className="inline-flex items-center gap-2">
                            <input
                              autoFocus
                              className={`${inputCls} w-28`}
                              inputMode="decimal"
                              placeholder="result pips"
                              value={closePips}
                              onChange={(e) => setClosePips(e.target.value)}
                            />
                            <button className={btnPrimary} onClick={() => void closeEntry(en)}>Save</button>
                            <button className={btnGhost} onClick={() => setClosingId(null)}>Cancel</button>
                          </span>
                        )}
                        {closingId !== en.id && (
                          <button className="ml-3 text-xs text-slate-500 hover:text-rose-300" onClick={() => void remove(en)}>
                            Delete
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {overall.trades > 0 && (
        <Card
          title="What your trades say"
          subtitle="R = result divided by the stop distance you risked. Positive expectancy means you make money per trade on average."
        >
          <div className="space-y-5 p-5">
            <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
              <Stat label="Closed trades" value={String(overall.trades)} sub={`${overall.wins} wins / ${overall.losses} losses`} />
              <Stat label="Win rate" value={`${overall.winRate.toFixed(0)}%`} />
              <Stat label="Net result" value={`${fmtSigned(overall.netPips, 1)} pips`} tone={pnlTone(overall.netPips)} sub={`${fmtSigned(overall.totalR, 1)}R total`} />
              <Stat label="Expectancy" value={`${fmtSigned(overall.expectancyR, 2)}R`} tone={pnlTone(overall.expectancyR)} sub="average per trade" />
            </div>

            <div className="overflow-x-auto rounded-xl border border-slate-800">
              <table className="w-full text-sm">
                <thead className="border-b border-slate-800">
                  <tr><Th>Setup</Th><Th right>Trades</Th><Th right>Win rate</Th><Th right>Net pips</Th><Th right>Expectancy</Th><Th right>Profit factor</Th></tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {bySetup.map((s) => (
                    <tr key={s.setup}>
                      <td className="px-5 py-3 font-medium">{s.setup}</td>
                      <td className="px-5 py-3 text-right tabular-nums">
                        {s.trades}
                        {s.trades < MIN_TRADES_TO_TRUST && <span className="ml-1 text-xs text-amber-300">(too few)</span>}
                      </td>
                      <td className="px-5 py-3 text-right tabular-nums">{s.winRate.toFixed(0)}%</td>
                      <td className={`px-5 py-3 text-right tabular-nums ${pnlTone(s.netPips)}`}>{fmtSigned(s.netPips, 1)}</td>
                      <td className={`px-5 py-3 text-right tabular-nums ${pnlTone(s.expectancyR)}`}>{fmtSigned(s.expectancyR, 2)}R</td>
                      <td className="px-5 py-3 text-right tabular-nums">{s.profitFactor === null ? '—' : s.profitFactor.toFixed(2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="text-xs text-slate-500">
              Don&apos;t trust a setup until it has at least {MIN_TRADES_TO_TRUST} closed trades. A handful of wins or losses is mostly luck.
            </p>
          </div>
        </Card>
      )}
    </div>
  );
}
