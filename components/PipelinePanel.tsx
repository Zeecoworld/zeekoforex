'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { getSupabaseBrowserClient } from '@/lib/supabase/browser';
import { apiFetch } from '@/lib/api';
import {
  DEMO_MIN_DAYS,
  DEMO_MIN_TRADES,
  MANDATE_BACKTEST_YEARS,
  MANDATE_SYMBOLS,
  MIN_REASON_CHARS,
  POOLED_SYMBOLS,
  STUDY_HOLDOUT_DAYS,
  STRATEGIES,
  describeIntelligenceOptions,
  evaluateDemoClearance,
  evaluatePooledVerdict,
  intelligenceFromParameters,
  isClearableSpentRuleSet,
  mandateVersionOf,
  nextMandateVersion,
  strategyLabel,
  strategyOfParameters,
  validateMandateRuleSetInput,
  type DemoTrade,
  type PooledEntry,
  type StrategyId,
} from '@/lib/pipeline';
import { ENABLED_INTELLIGENCE_DEFAULTS } from '@/netlify/lib/intelligence';
import {
  DAILY_PROFIT_LOCK_USD,
  EQUITY_FLOOR_USD,
  MAX_OPEN_POSITIONS,
  MAX_PENDING_ORDERS,
  MAX_RISK_PER_TRADE_USD,
  MAX_TOTAL_EXPOSURES,
  MAX_TOTAL_RISK_USD,
  MIN_RISK_REWARD,
} from '@/netlify/lib/mandate';
import { MIN_SPREAD_DAYS, MIN_SPREAD_SAMPLES, SPREAD_LOOKBACK_DAYS, spreadP90From, type SpreadSummaryRow } from '@/lib/spread';
import type { MandateBacktestJobResult, RuleSet } from '@/types/api';
import DiscoveryPanel from './DiscoveryPanel';
import { nonDefaultParams } from '@/netlify/lib/discovery';
import type { StrategyParams } from '@/netlify/lib/two-strategies';
import type { StrategyConfig } from '@/types/trading';
import { Card, Empty, btnGhost, btnPrimary, fmtDate, inputCls } from './ui';

const POLL_MS = 3000;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type BacktestRow = { id: string; created_at: string; status: string; progress: number; error: string | null; params: { ruleSetId: string }; result: MandateBacktestJobResult | null };
type DemoRow = DemoTrade & { strategy_id: string };

const ruleLabel = (r: RuleSet): string => {
  const strategy = strategyOfParameters(r.parameters);
  return strategy ? strategyLabel(strategy) : 'Model A/B (retired)';
};

const Badge = ({ tone, children }: { tone: 'green' | 'red' | 'amber' | 'slate'; children: string }) => {
  const cls = {
    green: 'bg-emerald-500/15 text-emerald-300',
    red: 'bg-rose-500/15 text-rose-300',
    amber: 'bg-amber-500/15 text-amber-300',
    slate: 'bg-slate-700/40 text-slate-400',
  }[tone];
  return <span className={`rounded-md px-2 py-0.5 text-xs font-semibold ${cls}`}>{children}</span>;
};

function Checks({ checks }: { checks: Array<{ label: string; ok: boolean; detail: string }> }) {
  return (
    <ul className="space-y-1.5 text-sm">
      {checks.map((c) => (
        <li key={c.label} className="flex gap-2">
          <span className={c.ok ? 'text-emerald-400' : 'text-rose-400'}>{c.ok ? '✓' : '✗'}</span>
          <span className="text-slate-300">
            {c.label} <span className="text-slate-500">· {c.detail}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}

export default function PipelinePanel({ strategies }: { strategies: StrategyConfig[] }) {
  const supabase = useMemo(() => getSupabaseBrowserClient(), []);

  const [ruleSets, setRuleSets] = useState<RuleSet[]>([]);
  const [backtests, setBacktests] = useState<BacktestRow[]>([]);
  const [demoTrades, setDemoTrades] = useState<DemoRow[]>([]);
  const [spreads, setSpreads] = useState<SpreadSummaryRow[]>([]);
  const [spreadMsg, setSpreadMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState<string | null>(null); // what is running right now
  const [stratDraft, setStratDraft] = useState<Record<string, { name: string; units: string }>>({});
  const [mandateSymbol, setMandateSymbol] = useState('EURUSD');
  const [mandateStrategy, setMandateStrategy] = useState<StrategyId>('london_breakout');
  const [mandateReason, setMandateReason] = useState('');
  const [mandateMsg, setMandateMsg] = useState<string | null>(null);
  // Parameters loaded from a discovery candidate (null = manual defaults).
  // They are sent with the next "Write rules" and frozen into that rule set.
  const [mandateParams, setMandateParams] = useState<StrategyParams | null>(null);
  // Intelligence upgrade (2026-12-19): off by default. When ticked, the
  // next rule set is written WITH the upgrade — breakeven/trailing/early
  // close, HTF direction + quality gate, support/resistance levels — and
  // gets its own one-shot backtest. A fixed version's PASS never applies
  // to it, and it never changes an existing rule set.
  const [useIntelligence, setUseIntelligence] = useState(false);

  const strategyIds = useMemo(() => strategies.filter((s) => s.rule_set_id).map((s) => s.id), [strategies]);

  const load = useCallback(async () => {
    setError(null);
    try {
      // Fetch backtest jobs WITHOUT the big `result` JSON first: a mandate
      // result carries the full per-trade list, and loading up to 200 of
      // them at once blew the browser stack ("Maximum call stack size
      // exceeded") on the Research pipeline. Results are fetched only for
      // the latest job per rule set, which is all the panel ever shows.
      const [rs, bt] = await Promise.all([
        supabase.from('ct_rule_sets').select('*').order('created_at', { ascending: false }),
        supabase.from('ct_backtest_jobs').select('id, created_at, status, progress, error, params').order('created_at', { ascending: false }).limit(200),
      ]);
      const first = rs.error ?? bt.error;
      if (first) {
        setError(
          /does not exist|schema cache/i.test(first.message)
            ? `${first.message}. Run the newest SQL migrations in Supabase (…mandate_rule_set_versions, then 20261217000003_two_strategies), then refresh.`
            : first.message,
        );
        return;
      }
      const jobs = ((bt.data ?? []) as unknown as BacktestRow[]).filter((r) => r.params?.ruleSetId);
      const latestByRuleSet = new Map<string, BacktestRow>();
      for (const j of jobs) {
        if (!latestByRuleSet.has(j.params.ruleSetId)) latestByRuleSet.set(j.params.ruleSetId, j);
      }
      const withResults = await Promise.all(
        [...latestByRuleSet.values()].map(async (j) => {
          const { data, error: resError } = await supabase.from('ct_backtest_jobs').select('result').eq('id', j.id).single();
          return { ...j, result: resError ? null : ((data as { result: MandateBacktestJobResult | null } | null)?.result ?? null) };
        }),
      );
      const { data: auth } = await supabase.auth.getUser();
      if (auth.user) {
        const sp = await supabase.rpc('ct_spread_summary', { p_user: auth.user.id, p_env: null, p_days: SPREAD_LOOKBACK_DAYS });
        if (!sp.error) setSpreads((sp.data ?? []) as SpreadSummaryRow[]);
      }
      // Keep archived versions in state: they stay hidden in the list below,
      // but the pooled verdict and the next-version label must still see them
      // (clearing a spent FAIL must not erase pooled evidence or reuse a version).
      setRuleSets(((rs.data ?? []) as RuleSet[]).filter((r) => ['model_ab', 'london_breakout', 'range_mean_reversion', 'trend_pullback'].includes(r.hypothesis)));
      // Legacy rule sets (pre-2026-12-17 pattern strategies) are not listed: they can no longer be backtested or traded.
      setBacktests(withResults);
    } catch (err) {
      // RangeError from the browser (stack overflow while parsing a huge
      // result payload) used to surface as a bare "Maximum call stack size
      // exceeded" with no way to retry. Show what failed and let him retry.
      console.error('Research pipeline load failed', err);
      setError(err instanceof Error ? `Could not load the Research pipeline: ${err.message}. Tap Retry below.` : 'Could not load the Research pipeline.');
    }
  }, [supabase]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (strategyIds.length === 0) {
      setDemoTrades([]);
      return;
    }
    void supabase
      .from('ct_trades')
      .select('strategy_id, pnl, status, opened_at, closed_at')
      .eq('environment', 'demo')
      .in('strategy_id', strategyIds)
      .limit(2000)
      .then(({ data }) => setDemoTrades((data ?? []) as DemoRow[]));
  }, [supabase, strategyIds]);

  const runJob = async (table: 'ct_backtest_jobs', params: object, fn: 'backtest-background', label: string): Promise<void> => {
    const { data: auth } = await supabase.auth.getUser();
    if (!auth.user) throw new Error('Please sign in again.');
    const { data: job, error: insertError } = await supabase.from(table).insert({ user_id: auth.user.id, params }).select('id').single();
    if (insertError || !job) throw new Error(insertError?.message ?? 'Could not queue the job.');
    const id = (job as { id: string }).id;
    await apiFetch(fn, { method: 'POST', body: { jobId: id } });

    const startedAt = Date.now();
    for (;;) {
      await sleep(POLL_MS);
      const { data } = await supabase.from(table).select('status, progress, error').eq('id', id).single();
      const j = data as { status: string; progress: number; error: string | null } | null;
      if (!j) throw new Error('Lost track of the job.');
      setLive(`${label}: ${j.status} ${j.progress}%`);
      if (j.status === 'done') return;
      if (j.status === 'error') throw new Error(j.error ?? 'The job failed.');
      if (j.status === 'queued' && Date.now() - startedAt > 60_000) throw new Error('The background function never started. Check that the latest version is deployed.');
      if (Date.now() - startedAt > 15 * 60_000) throw new Error('The job timed out.');
    }
  };

  const readSpreadsNow = async () => {
    setSpreadMsg('Reading live quotes (about 10 seconds)...');
    try {
      const out = await apiFetch<{ sampled: Array<{ symbol: string; spreadPips: number }>; skipped: string[] }>('spread-now', { method: 'POST' });
      const got = out.sampled.map((x) => `${x.symbol} ${x.spreadPips}`).join(', ');
      setSpreadMsg(`${got ? `Got: ${got} pips. ` : 'No quotes received. '}${out.skipped.length ? `Skipped: ${out.skipped.join('; ')}.` : ''}`);
      await load();
    } catch (err) {
      setSpreadMsg(err instanceof Error ? err.message : 'Could not read spreads.');
    }
  };

  /** Create a frozen rule set for one of the 3 strategies + one pair. */
  const createMandateRuleSet = async () => {
    setError(null);
    setMandateMsg(null);
    const checked = validateMandateRuleSetInput({ symbol: mandateSymbol, strategy: mandateStrategy, reason: mandateReason });
    if (!checked.ok) return setError(checked.error);
    try {
      const out = await apiFetch<{ id: string; version: number; spreadPips: number; spreadDetail: string }>('create-mandate-rule-set', {
        method: 'POST',
        body: {
          symbol: checked.symbol, strategy: checked.strategy, reason: checked.reason,
          ...(mandateParams ? { params: mandateParams } : {}),
          ...(useIntelligence ? { intelligence: ENABLED_INTELLIGENCE_DEFAULTS } : {}),
        },
      });
      setMandateMsg(`Rules v${out.version} written for ${checked.symbol} (${strategyLabel(checked.strategy)}), spread ${out.spreadPips} pips (${out.spreadDetail}).${mandateParams ? ' Discovery parameters frozen into these rules.' : ''}${useIntelligence ? ` Intelligence upgrade enabled — ${describeIntelligenceOptions(ENABLED_INTELLIGENCE_DEFAULTS)}. It needs its own backtest PASS before demo; the fixed version's PASS does not apply.` : ''} Now run its backtest — once.`);
      setMandateReason('');
      setMandateParams(null);
      setUseIntelligence(false);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not write the rules.');
    }
  };

  /** Prefill the rule form from a discovery candidate (DiscoveryPanel). */
  const useDiscoveryCandidate = (strategy: StrategyId, symbol: string, params: StrategyParams, reason: string) => {
    setMandateStrategy(strategy);
    setMandateSymbol(symbol);
    setMandateReason(reason);
    setMandateParams(params);
    setMandateMsg(`Discovery rule loaded for ${symbol} (${strategyLabel(strategy)}). Review the reason text, then write the rules — they freeze with these parameters and still get their one-shot backtest.`);
  };

  const backtestOne = async (r: RuleSet) => {
    setError(null);
    if (!window.confirm('The final exam can only be taken ONCE for these rules. Run it now?')) return;
    try {
      await runJob('ct_backtest_jobs', { ruleSetId: r.id }, 'backtest-background', `Backtesting ${r.symbol} ${r.timeframe}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The backtest failed.');
    }
    setLive(null);
    await load();
  };

  /** Clear spent FAIL versions out of sight (archived server-side; the
   *  database keeps them as audit history). PASS / un-backtested /
   *  strategy-backed versions are never clearable. */
  const clearSpent = async (only?: RuleSet) => {
    const label = only ? `${only.symbol} v${mandateVersionOf(only)}` : 'all spent FAIL rule sets';
    if (!window.confirm(`Clear ${label}? They will disappear from this list. The database keeps them as audit history, and they can never be re-backtested or traded.`)) return;
    setError(null);
    try {
      const out = await apiFetch<{ archived: number; message: string }>('archive-mandate-rule-sets', {
        method: 'POST',
        body: only ? { ruleSetIds: [only.id] } : {},
      });
      setMandateMsg(out.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not clear the old rule sets.');
    }
    await load();
  };

  const createStrategy = async (r: RuleSet) => {
    setError(null);
    const d = stratDraft[r.id] ?? { name: `${ruleLabel(r)} ${r.symbol}`, units: '1000' };
    const units = Number(d.units);
    if (!Number.isInteger(units) || units <= 0) return setError('Size must be a positive whole number of units.');
    const { data: auth } = await supabase.auth.getUser();
    if (!auth.user) return setError('Please sign in again.');
    // symbol, timeframe and parameters are copied from the rule set by the database; what is sent here is ignored.
    const { error: insertError } = await supabase.from('ct_strategy_configs').insert({
      user_id: auth.user.id,
      name: d.name.trim() || `${r.symbol} ${r.timeframe}`,
      rule_set_id: r.id,
      symbol: r.symbol,
      timeframe: r.timeframe,
      lot_size_units: units,
      max_open_positions: MAX_OPEN_POSITIONS,
      parameters: r.parameters,
      is_running: false,
    });
    if (insertError) setError(insertError.message);
  };

  // NOTE: error jobs are NOT filtered out here. A failed backtest used to
  // vanish completely (no badge, no error, Run button back as if never
  // run) — exactly "I hit Run but saw no result". The DB gate treats an
  // error job as not spent, so a failed run can be retried on the same
  // rule set; the list below shows BACKTEST ERROR + the reason.
  const backtestFor = (ruleSetId: string): BacktestRow | undefined => backtests.find((b) => b.params.ruleSetId === ruleSetId);
  const running = live !== null;
  const visibleRuleSets = ruleSets.filter((r) => !r.archived_at); // cleared spent versions stay hidden

  // Pooled verdict per strategy: latest version of THAT strategy+pair
  // (archived included, so clearing cannot erase evidence).
  const pooledFor = (strategy: StrategyId): { entries: PooledEntry[]; verdict: ReturnType<typeof evaluatePooledVerdict> } => {
    const entries: PooledEntry[] = POOLED_SYMBOLS.map((symbol) => {
      const versions = ruleSets.filter((r) => r.symbol === symbol && strategyOfParameters(r.parameters) === strategy);
      const latest = versions.length
        ? versions.reduce((a, b) => (mandateVersionOf(b) > mandateVersionOf(a) ? b : a))
        : null;
      if (!latest) return { symbol, version: null, strategy: null, status: 'missing' as const };
      const version = mandateVersionOf(latest);
      const bt = backtestFor(latest.id);
      const result = bt?.status === 'done' && bt.result?.kind === 'mandate' ? bt.result : null;
      if (!result) return { symbol, version, strategy, status: 'pending-backtest' as const };
      const m = result.mandate.metrics;
      return {
        symbol, version, strategy, status: 'done' as const,
        lossCapHalted: result.mandate.lossCapHaltedAt !== null,
        metrics: {
          trades: m.trades, expectancyR: m.expectancyR, profitFactor: m.profitFactor,
          netUsd: m.netUsd, grossWinUsd: m.grossWinUsd, grossLossUsd: m.grossLossUsd,
          longestLossStreak: m.longestLossStreak, streakLossUsd: m.streakSurvival.streakLossUsd,
        },
      };
    });
    return { entries, verdict: evaluatePooledVerdict(entries) };
  };

  return (
    <div className="space-y-6">
      <Card
        title="Research pipeline — 3 strategies only"
        subtitle="London breakout (dead) or range mean reversion or trend pullback → backtest once → demo → small live. Model A/B is retired (its spent rule sets can be cleared below). Well-known does not mean profitable: FAIL = kill, not tweak."
      >
        <div className="grid gap-3 p-5 text-xs text-slate-400 sm:grid-cols-4">
          {['1 Rules (1 of 3 strategies)', '2 Backtest (once)', '3 Demo', '4 Live, small'].map((s) => (
            <div key={s} className="rounded-lg border border-slate-800 px-3 py-2 text-center text-slate-300">{s}</div>
          ))}
        </div>
        {error && (
          <div role="alert" className="mx-5 mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-200">
            <span className="whitespace-pre-line flex-1">{error}</span>
            <button className={btnGhost} disabled={running} onClick={() => void load()}>Retry</button>
          </div>
        )}
        {live && <p className="mx-5 mb-4 rounded-lg border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-sm text-sky-200">{live}</p>}
      </Card>

      <Card
        title="0 · Measure your real spreads"
        subtitle={`The bot samples the spread you actually pay every 5 minutes while the market is open (published deploy only). Rule sets and the live spread guard use the 90th percentile, and need ${MIN_SPREAD_SAMPLES}+ readings over ${MIN_SPREAD_DAYS}+ days. Commission is not included: set SPREAD_EXTRA_PIPS on Netlify if your account charges it.`}
        action={<button className={btnGhost} disabled={running} onClick={() => void readSpreadsNow()}>Take a reading now</button>}
      >
        {spreadMsg && <p className="mx-5 mt-4 rounded-lg border border-slate-700 px-3 py-2 text-sm text-slate-300">{spreadMsg}</p>}
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wider text-slate-500">
                <th className="px-5 py-3">Pair</th>
                <th className="px-5 py-3">Readings</th>
                <th className="px-5 py-3">Median (pips)</th>
                <th className="px-5 py-3">Rules & guard will use (p90)</th>
                <th className="px-5 py-3">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {MANDATE_SYMBOLS.map((sym) => {
                const row = spreads.find((r) => r.symbol === sym);
                const used = spreadP90From(row, 0);
                return (
                  <tr key={sym}>
                    <td className="px-5 py-2.5 font-medium">{sym}</td>
                    <td className="px-5 py-2.5 text-slate-400">{row?.samples ?? 0}</td>
                    <td className="px-5 py-2.5 text-slate-400">{row ? Number(row.median_pips).toFixed(2) : '—'}</td>
                    <td className="px-5 py-2.5 text-slate-400">{row ? Number(row.p90_pips).toFixed(2) : '—'}</td>
                    <td className="px-5 py-2.5">{used.ok ? <Badge tone="green">READY</Badge> : <Badge tone="amber">{`COLLECTING: ${used.reason}`}</Badge>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>

      <DiscoveryPanel onUseCandidate={useDiscoveryCandidate} />

      <Card
        title="1 · Write strategy rules — pick 1 of 3"
        subtitle="One rule set = one strategy + one pair, versioned per strategy+pair, backtested exactly once, judged pooled per strategy across 5 pairs (15 backtests total). Only a per-pair PASS can become a demo strategy."
      >
        <div className="space-y-4 p-5">
          <p className="rounded-lg border border-slate-800 bg-slate-900/50 px-3 py-2 text-xs text-slate-400">
            Prefilled from the mandate — these cannot be changed here: risk USD {MAX_RISK_PER_TRADE_USD}/trade · USD {MAX_TOTAL_RISK_USD} total
            (open + pending) · equity floor USD {EQUITY_FLOOR_USD} · profit lock USD {DAILY_PROFIT_LOCK_USD}/day · min RR 1:{MIN_RISK_REWARD} ·
            max {MAX_OPEN_POSITIONS} open / {MAX_PENDING_ORDERS} pending / {MAX_TOTAL_EXPOSURES} combined · Lagos 09:00–21:00 weekdays ·
            flat by 21:00 Lagos every day · one trade per pair per day · 30-min news blackout · market entries only (no pending orders).
          </p>
          <p className="rounded-lg border border-slate-800 bg-slate-900/50 px-3 py-2 text-xs text-slate-400">
            Safety-first guardrails, enforced on every live scan and modelled in the backtest: no trade when the current spread is wider than the
            measured p90 for the pair · no new entry after 2 consecutive losses that day · at most 1 USD-long + 1 USD-short exposure at once ·
            no new entry once equity has fallen USD 10 from the day&apos;s open (realised + unrealised).
          </p>
          <p className="rounded-lg border border-teal-500/20 bg-teal-500/5 px-3 py-2 text-xs text-slate-400">
            <span className="text-teal-300">London breakout:</span> 09:00–11:00 Lagos range, breakout close, retest entry by 16:00, target 2R. {' '}
            <span className="text-teal-300">Mean reversion:</span> H1 Bollinger(20,2)+RSI extreme, only when ADX&lt;20, target 2R through the middle band, skipped if 2R exits the opposite band. {' '}
            <span className="text-teal-300">Trend pullback:</span> H4+D1 EMA trend aligned, H1 pullback to the EMA, M15 confirmation close back in trend direction, target 2R.
            Donchian/Turtle is not used (multi-day holding breaks the no-overnight mandate).
          </p>
          <div className="flex flex-wrap items-end gap-3">
            <label className="space-y-1 text-xs text-slate-400">
              Pair
              <select className={inputCls} value={mandateSymbol} onChange={(e) => setMandateSymbol(e.target.value)}>
                {MANDATE_SYMBOLS.map((s) => <option key={s}>{s}</option>)}
              </select>
            </label>
            <label className="space-y-1 text-xs text-slate-400">
              Strategy
              <select className={inputCls} value={mandateStrategy} onChange={(e) => setMandateStrategy(e.target.value as StrategyId)}>
                {STRATEGIES.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
              </select>
            </label>
            <p className="text-xs text-slate-500">
              {(() => {
                const row = spreads.find((r) => r.symbol === mandateSymbol);
                const used = spreadP90From(row, 0);
                return used.ok ? `Spread READY: ${used.detail}` : `Spread not ready: ${used.reason} — the backtest uses the measured p90, so collect readings first.`;
              })()}
            </p>
          </div>
          {mandateParams && (
            <p className="rounded-lg border border-teal-500/20 bg-teal-500/5 px-3 py-2 text-xs text-slate-400">
              Discovery parameters attached to the next rule set:{' '}
              <span className="text-teal-300">{nonDefaultParams(mandateParams)}</span>{' '}
              <button className="ml-2 underline" onClick={() => setMandateParams(null)}>
                use manual defaults instead
              </button>
            </p>
          )}
          <label className="block space-y-1 text-xs text-slate-400">
            Why should {strategyLabel(mandateStrategy)} work on {mandateSymbol}? (min {MIN_REASON_CHARS} characters — frozen once written)
            <textarea className={`${inputCls} min-h-24`} value={mandateReason} onChange={(e) => setMandateReason(e.target.value)} />
          </label>
          <label className="flex items-start gap-2 rounded-lg border border-slate-800 bg-slate-900/50 px-3 py-2 text-xs text-slate-400">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={useIntelligence}
              onChange={(e) => setUseIntelligence(e.target.checked)}
            />
            <span>
              <span className="font-medium text-slate-200">Intelligence upgrade (new version, off by default)</span>
              <br />
              Breakeven at 1R, trailing stop from 1.5R, early close on HTF trend flip or before news; entries also need D1/H4/H1
              direction alignment and a quality score ≥ 3/6; entries must sit at a support/resistance level, stops go beyond the
              invalidating level, targets sit before the opposing level. This writes a NEW rule version with its own one-shot
              backtest — a fixed version&apos;s PASS does not carry over, and existing rules are never changed.
            </span>
          </label>
          {mandateMsg && <p className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-200">{mandateMsg}</p>}
          {(() => {
            const existing = ruleSets.filter((r) => r.symbol === mandateSymbol && strategyOfParameters(r.parameters) === mandateStrategy);
            const next = nextMandateVersion(existing.map((r) => r.version));
            return (
              <>
                {existing.length > 0 && (
                  <p className="text-xs text-slate-500">
                    {mandateSymbol} {strategyLabel(mandateStrategy)} already has {existing.map((r) => `v${mandateVersionOf(r)}`).join(', ')} below
                    {existing.some((r) => backtestFor(r.id)) ? ' (backtested versions are spent history)' : ''}.
                    Writing rules again creates v{next} — a new frozen rule set, judged by its own one-shot backtest.
                  </p>
                )}
                <button className={btnPrimary} disabled={running || mandateReason.trim().length < MIN_REASON_CHARS} onClick={() => void createMandateRuleSet()}>
                  {existing.length > 0 ? `Write new version (v${next}) for ${mandateSymbol}` : `Write rules for ${mandateSymbol}`}
                </button>
              </>
            );
          })()}
          <p className="text-xs text-slate-500">
            Backtest: up to {MANDATE_BACKTEST_YEARS} years of past M15 data requested from cTrader (actual bars/from/to shown in the result if the broker returns less),
            H1 resampled, spread + slippage, next-bar market fills, flat by 21:00 daily, last {STUDY_HOLDOUT_DAYS} days sealed. One run per rule set.
          </p>
        </div>
      </Card>

      {STRATEGIES.map((strat) => {
        const { entries, verdict: pooled } = pooledFor(strat.id);
        return (
      <Card
        key={strat.id}
        title={`Pooled 5-pair verdict — ${strat.short}`}
        subtitle="EURUSD, GBPUSD, USDJPY, AUDUSD and USDCAD judged together on their latest version of this strategy (no pair dropped for losing). INCOMPLETE until all 5 backtests are done — a partial set can never pass."
      >
        <div className="space-y-3 p-5">
          <p className="text-sm font-medium text-slate-200">
            {pooled.complete
              ? `Pooled worth demo: ${pooled.pass ? 'YES' : 'NO'}`
              : `INCOMPLETE — ${pooled.doneCount}/5 backtests done`}
            {' · '}{pooled.totalTrades} pooled trades · expectancy {pooled.expectancyR ?? '—'}R · profit factor {pooled.profitFactor ?? '—'} ·
            net USD {pooled.netUsd} · worst streak loss {pooled.worstStreakLossUsd === null ? '—' : `USD ${pooled.worstStreakLossUsd} (${pooled.worstStreakSymbol})`}
          </p>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase tracking-wider text-slate-500">
                  <th className="py-2 pr-4">Pair</th><th className="py-2 pr-4">Latest</th><th className="py-2 pr-4">Status</th>
                  <th className="py-2 pr-4">Trades</th><th className="py-2 pr-4">Expectancy</th><th className="py-2 pr-4">Net</th><th className="py-2">Streak loss</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {entries.map((e) => (
                  <tr key={e.symbol}>
                    <td className="py-2 pr-4 font-medium">{e.symbol}</td>
                    <td className="py-2 pr-4 text-slate-400">{e.version === null ? '—' : `v${e.version}`}</td>
                    <td className="py-2 pr-4">
                      {e.status === 'done' ? <Badge tone="green">DONE</Badge>
                        : e.status === 'pending-backtest' ? <Badge tone="amber">BACKTEST PENDING</Badge>
                        : <Badge tone="slate">NO RULES</Badge>}
                    </td>
                    <td className="py-2 pr-4 text-slate-400">{e.metrics?.trades ?? '—'}</td>
                    <td className="py-2 pr-4 text-slate-400">{e.metrics ? `${e.metrics.expectancyR}R` : '—'}</td>
                    <td className="py-2 pr-4 text-slate-400">{e.metrics ? `USD ${e.metrics.netUsd}` : '—'}</td>
                    <td className="py-2 text-slate-400">{e.metrics ? `USD ${e.metrics.streakLossUsd} (streak ${e.metrics.longestLossStreak})` : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Checks checks={pooled.checks} />
          <p className="text-xs text-slate-500">
            Honest limits: five separate per-pair simulations, each with its own USD 10 cap; pooling aggregates stored metrics
            (profit factor exact from gross win/loss), not a joint portfolio simulation. Pooled YES does not unlock a demo
            strategy — the database still requires a per-pair PASS. FAIL = kill this strategy, do not tweak it into a pass.
          </p>
        </div>
      </Card>
        );
      })}

      <Card
        title="2 · Rules  →  3 · Backtest  →  4 · Demo"
        subtitle="Each version can be backtested once, on the sealed final-exam window. Only a PASS can become a demo strategy. Spent FAIL versions can be cleared out of sight (kept in the database as audit history)."
        action={(() => {
          const clearable = visibleRuleSets.filter((r) => {
            const bt = backtestFor(r.id);
            return isClearableSpentRuleSet({
              archivedAt: r.archived_at,
              verdict: bt?.status === 'done' ? bt.result?.verdict ?? null : null,
              hasSpentBacktest: Boolean(bt),
              hasStrategy: strategies.some((x) => x.rule_set_id === r.id),
            });
          });
          return clearable.length > 0 ? (
            <button className={btnGhost} disabled={running} onClick={() => void clearSpent()}>
              Clear old spent rule sets ({clearable.length})
            </button>
          ) : undefined;
        })()}
      >
        {visibleRuleSets.length === 0 ? (
          <Empty title="No rules yet" hint="Write rules for one strategy + pair above, then run its backtest." />
        ) : (
          <ul className="divide-y divide-slate-800/70">
            {visibleRuleSets.map((r) => {
              const bt = backtestFor(r.id);
              const result = bt?.status === 'done' ? bt.result : null;
              const mandateResult = result && result.kind === 'mandate' ? result : null;
              const strategy = strategies.find((s) => s.rule_set_id === r.id);
              const draft = stratDraft[r.id] ?? { name: `${ruleLabel(r)} ${r.symbol} v${mandateVersionOf(r)}`, units: '1000' };
              const clearance = strategy
                ? evaluateDemoClearance(demoTrades.filter((d) => d.strategy_id === strategy.id), new Date())
                : null;
              return (
                <li key={r.id} className="space-y-3 px-5 py-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <p className="font-medium">
                      {r.symbol} v{mandateVersionOf(r)} · {r.timeframe} · {ruleLabel(r)}
                      <span className="ml-2 rounded-md bg-teal-500/15 px-2 py-0.5 text-xs font-medium text-teal-300">MANDATE v{mandateVersionOf(r)}</span>
                      {(() => {
                        const intel = intelligenceFromParameters(r.parameters);
                        return intel?.enabled ? (
                          <span className="ml-2 rounded-md bg-violet-500/15 px-2 py-0.5 text-xs font-medium text-violet-300" title={describeIntelligenceOptions(intel)}>INTELLIGENCE</span>
                        ) : null;
                      })()}
                      {bt && <span className="ml-2 text-xs font-normal text-slate-500">spent</span>}
                      <span className="ml-2 text-xs font-normal text-slate-500">rules written {fmtDate(r.created_at)}</span>
                    </p>
                    <div className="flex items-center gap-2">
                      {result ? <Badge tone={result.verdict === 'PASS' ? 'green' : 'red'}>{`BACKTEST ${result.verdict}`}</Badge> : bt?.status === 'error' ? <Badge tone="red">BACKTEST ERROR</Badge> : bt ? <Badge tone="amber">{`BACKTEST ${bt.status.toUpperCase()}`}</Badge> : <Badge tone="slate">NOT BACKTESTED</Badge>}
                      {(!bt || bt.status === 'error') && strategyOfParameters(r.parameters) && (
                        <button className={btnPrimary} disabled={running} onClick={() => void backtestOne(r)}>{bt?.status === 'error' ? 'Retry backtest' : 'Run backtest (once)'}</button>
                      )}
                      {isClearableSpentRuleSet({
                        archivedAt: r.archived_at,
                        verdict: result?.verdict ?? null,
                        hasSpentBacktest: Boolean(bt),
                        hasStrategy: Boolean(strategy),
                      }) && (
                        <button className={btnGhost} disabled={running} onClick={() => void clearSpent(r)}>Clear</button>
                      )}
                    </div>
                  </div>
                  <p className="text-xs text-slate-500">Reason: {r.reason}</p>
                  {bt?.status === 'error' && (
                    <p className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-200">
                      Backtest failed: {bt.error ?? 'unknown error'}. The rules are NOT spent, hit “Retry backtest” above. If it says the background function never started, the latest deploy did not include the backtest function, redeploy the newest zip.
                    </p>
                  )}

                  {mandateResult && (
                    <div className="space-y-3 rounded-lg border border-slate-800 p-3">
                      <p className="text-sm font-medium text-slate-200">
                        Mandate backtest — worth demo: {mandateResult.mandate.verdict.worthDemo.pass ? 'YES' : 'NO'}
                        {' · '}worth live forward test: {mandateResult.mandate.verdict.worthLiveForward.pass ? 'YES' : 'NO'}
                      </p>
                      <Checks checks={mandateResult.checks} />
                      <p className="text-xs text-slate-400">
                        {mandateResult.mandate.metrics.trades} trades · win rate {mandateResult.mandate.metrics.winRatePct}% ·
                        expectancy {mandateResult.mandate.metrics.expectancyR}R · profit factor {mandateResult.mandate.metrics.profitFactor ?? '—'} ·
                        net USD {mandateResult.mandate.metrics.netUsd} · max drawdown USD {mandateResult.mandate.metrics.maxDrawdownUsd} ·
                        longest loss streak {mandateResult.mandate.metrics.longestLossStreak} ({mandateResult.mandate.metrics.streakSurvival.streakLossUsd} USD loss,{' '}
                        {mandateResult.mandate.metrics.streakSurvival.survives ? 'survives the USD 10 cap' : 'would breach the USD 10 cap'})
                      </p>
                      {mandateResult.mandate.perStrategy && (
                      <p className="text-xs text-slate-400">
                        Strategy: {strategyLabel(mandateResult.strategy ?? mandateResult.mandate.strategy)} · {mandateResult.mandate.perStrategy[mandateResult.mandate.strategy]?.trades ?? mandateResult.mandate.metrics.trades} trades
                      </p>
                      )}
                      <p className="text-xs text-slate-400">
                        Per pair — {Object.entries(mandateResult.mandate.perPair).map(([sym, m]) => `${sym}: ${m.trades} trades, ${m.expectancyR}R, USD ${m.netUsd}`).join(' · ')}
                      </p>
                      <p className="text-xs text-slate-400">
                        History: {mandateResult.days} days ({mandateResult.barCount} M15 bars) ·
                        holdout ({mandateResult.mandate.holdoutDays} days): {mandateResult.mandate.holdout ? `${mandateResult.mandate.holdout.trades} trades, ${mandateResult.mandate.holdout.expectancyR}R` : 'none'} ·
                        spread {mandateResult.spreadPips} pips
                      </p>
                      <p className="text-xs text-slate-400">
                        Guardrails skipped entries — spread {mandateResult.mandate.guardrailSkips.spread} · loss streak {mandateResult.mandate.guardrailSkips.lossStreak} ·
                        USD direction {mandateResult.mandate.guardrailSkips.usdDirection} · drawdown {mandateResult.mandate.guardrailSkips.drawdown}
                        {mandateResult.mandate.spreadGuardBlocked ? ' · spread guard blocked every entry (assumed spread wider than measured p90)' : ''}
                      </p>
                      {mandateResult.mandate.intelligenceSkips && (mandateResult.mandate.intelligenceSkips.direction > 0 || mandateResult.mandate.intelligenceSkips.quality > 0) && (
                        <p className="text-xs text-slate-400">
                          Intelligence skipped entries — counter-trend {mandateResult.mandate.intelligenceSkips.direction} · quality {mandateResult.mandate.intelligenceSkips.quality}
                        </p>
                      )}
                      {mandateResult.mandate.managementExits && (mandateResult.mandate.managementExits.breakeven > 0 || mandateResult.mandate.managementExits.trailing > 0 || mandateResult.mandate.managementExits.trendFlip > 0 || mandateResult.mandate.managementExits.newsClose > 0) && (
                        <p className="text-xs text-slate-400">
                          Intelligence exits — breakeven stops hit {mandateResult.mandate.managementExits.breakeven} · trailing stops hit {mandateResult.mandate.managementExits.trailing} · trend-flip closes {mandateResult.mandate.managementExits.trendFlip} · news closes {mandateResult.mandate.managementExits.newsClose}
                        </p>
                      )}
                      {(mandateResult.mandate.strategyDiagnostics || mandateResult.mandate.modelADiagnostics) && (
                        <p className="text-xs text-slate-400">
                          Why setups did (or did not) fire:{' '}
                          {Object.entries(mandateResult.mandate.strategyDiagnostics ?? mandateResult.mandate.modelADiagnostics ?? {}).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`).join(' · ') || 'none recorded'}
                        </p>
                      )}
                      <div>
                        <p className="text-xs font-medium text-slate-300">Live-forward checks (for information — demo comes first):</p>
                        <Checks checks={mandateResult.liveChecks} />
                      </div>
                      {mandateResult.notes.map((n) => (
                        <p key={n} className="text-xs text-amber-200/90">Note: {n}</p>
                      ))}
                      {mandateResult.verdict === 'FAIL' && (
                        <p className="text-xs text-rose-300">Not worth demo. The final exam is spent for this version — do not tweak numbers to re-roll it. If the pooled verdict for this strategy also fails, kill the strategy.</p>
                      )}
                    </div>
                  )}

                  {result?.verdict === 'PASS' && !strategy && strategyOfParameters(r.parameters) && (
                    <div className="flex flex-wrap items-end gap-3 rounded-lg border border-emerald-500/20 bg-emerald-500/5 p-3">
                      <label className="space-y-1 text-xs text-slate-400">
                        Strategy name
                        <input className={inputCls} value={draft.name} onChange={(e) => setStratDraft((p) => ({ ...p, [r.id]: { ...draft, name: e.target.value } }))} />
                      </label>
                      <label className="space-y-1 text-xs text-slate-400">
                        Size (units)
                        <input className={inputCls} inputMode="numeric" value={draft.units} onChange={(e) => setStratDraft((p) => ({ ...p, [r.id]: { ...draft, units: e.target.value } }))} />
                      </label>
                      <button className={btnPrimary} onClick={() => void createStrategy(r)}>Create demo strategy</button>
                    </div>
                  )}

                  {strategy && clearance && (
                    <div className="space-y-2 rounded-lg border border-slate-800 p-3">
                      <p className="text-sm font-medium text-slate-200">
                        3 · Demo → 4 · Live, small <span className="ml-1 text-xs font-normal text-slate-500">({strategy.name}; switch it on in the list above)</span>
                      </p>
                      <Checks checks={clearance.checks} />
                      <p className="text-xs text-slate-500">
                        {clearance.cleared
                          ? 'Cleared for live. Real orders are still capped by the mandate (USD 2/trade, USD 10 total, USD 9,990 floor) and need CTRADER_ENVIRONMENT=live plus ALLOW_LIVE_TRADING=true on Netlify.'
                          : `Live orders stay blocked until demo shows ${DEMO_MIN_TRADES}+ closed trades over ${DEMO_MIN_DAYS}+ days with a real profit.`}{' '}
                        Live size is set by the mandate&apos;s USD risk caps, not by a unit limit.
                      </p>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Card>
    </div>
  );
}
