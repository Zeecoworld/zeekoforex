'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { getSupabaseBrowserClient } from '@/lib/supabase/browser';
import { apiFetch } from '@/lib/api';
import { STRATEGIES, type StrategyId } from '@/lib/pipeline';
import {
  DISCOVERY_DEFAULT_CANDIDATES,
  DISCOVERY_MAX_CANDIDATES,
  discoveryReasonText,
  nonDefaultParams,
  type DiscoveryCandidate,
  type DiscoveryMetrics,
  type DiscoveryRunResult,
} from '@/netlify/lib/discovery';
import type { StrategyParams } from '@/netlify/lib/two-strategies';
import { Card, btnGhost, btnPrimary, inputCls } from './ui';

const POLL_MS = 3000;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type DiscoveryRunRow = {
  id: string;
  created_at: string;
  status: string;
  progress: number;
  error: string | null;
  params: { strategy?: string; symbol?: string; seed?: number; maxCandidates?: number };
  result: DiscoveryRunResult | null;
};

const fmtMetrics = (m: DiscoveryMetrics): string =>
  `${m.trades} trades · ${m.expectancyR}R · PF ${m.profitFactor ?? 'n/a'} · net USD ${m.netUsd} · streak USD ${m.streakLossUsd}${m.lossCapHalted ? ' · CAP HALTED' : ''}`;

/**
 * Discovery — let the bot search for rules (capped, so it cannot overfit).
 * Runs the background search for one strategy across the 5 pooled pairs,
 * shows the top 3 surviving candidates with in-sample + sealed-validation
 * numbers, and offers a one-click "Use this rule" that prefills the frozen
 * rule-set form in the Research pipeline. Discovery only suggests: writing
 * the rule set and its one-shot backtest still happen in the pipeline.
 */
export default function DiscoveryPanel({
  onUseCandidate,
}: {
  onUseCandidate: (strategy: StrategyId, symbol: string, params: StrategyParams, reason: string) => void;
}) {
  const supabase = useMemo(() => getSupabaseBrowserClient(), []);
  const [strategy, setStrategy] = useState<StrategyId>('london_breakout');
  const [runs, setRuns] = useState<DiscoveryRunRow[]>([]);
  const [live, setLive] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const { data, error: qError } = await supabase
      .from('ct_discovery_runs')
      .select('id, created_at, status, progress, error, params, result')
      .order('created_at', { ascending: false })
      .limit(10);
    if (qError) {
      setError(
        /does not exist|schema cache/i.test(qError.message)
          ? `${qError.message}. Run the newest Supabase migration (20261218000004_discovery.sql), then refresh.`
          : qError.message,
      );
      return;
    }
    setRuns(((data ?? []) as unknown as DiscoveryRunRow[]));
  }, [supabase]);

  useEffect(() => {
    void load();
  }, [load]);

  const latest = runs.find((r) => r.params?.strategy === strategy) ?? null;
  const running = live !== null;

  const runDiscovery = async () => {
    if (
      !window.confirm(
        'Discovery searches up to 60 parameter variations of this strategy over 3 years of history and keeps only the ones that ALSO survive a sealed 180-day validation window. It only suggests rules — nothing is written, enabled or traded. It takes a few minutes. Run it?',
      )
    ) {
      return;
    }
    setError(null);
    try {
      const { data: auth } = await supabase.auth.getUser();
      if (!auth.user) throw new Error('Please sign in again.');
      const { data: job, error: insertError } = await supabase
        .from('ct_discovery_runs')
        .insert({ user_id: auth.user.id, params: { strategy, seed: 1, maxCandidates: DISCOVERY_DEFAULT_CANDIDATES } })
        .select('id')
        .single();
      if (insertError || !job) throw new Error(insertError?.message ?? 'Could not queue discovery.');
      const id = (job as { id: string }).id;
      await apiFetch('discovery-background', { method: 'POST', body: { jobId: id } });
      const startedAt = Date.now();
      for (;;) {
        await sleep(POLL_MS);
        const { data } = await supabase.from('ct_discovery_runs').select('status, progress, error').eq('id', id).single();
        const j = data as { status: string; progress: number; error: string | null } | null;
        if (!j) throw new Error('Lost track of the discovery run.');
        setLive(`Discovery (${strategy}): ${j.status} ${j.progress}%`);
        if (j.status === 'done') break;
        if (j.status === 'error') throw new Error(j.error ?? 'Discovery failed.');
        if (j.status === 'queued' && Date.now() - startedAt > 60_000) {
          throw new Error('The discovery function never started. Check that the latest version is deployed.');
        }
        if (Date.now() - startedAt > 15 * 60_000) throw new Error('Discovery timed out.');
      }
    } catch (err) {
      // "Failed to fetch" is the browser saying the request itself never
      // reached the function — the page is new but the background function
      // is not live on this deploy (most often: the site was deployed by
      // drag-and-drop, which does not ship Netlify Functions, or the Git
      // build is still running). The queued row is harmless: discovery
      // never started, nothing was searched, and retrying queues a fresh
      // run. Say that plainly instead of the bare browser error.
      const msg = err instanceof Error ? err.message : 'Discovery failed.';
      setError(
        /failed to fetch/i.test(msg)
          ? 'Could not reach the discovery function ("Failed to fetch"). The page is the new version but the background function is not live on this deploy yet — redeploy from Git (not drag-and-drop), wait for the Netlify build to finish, then hit Run discovery again. The QUEUED run below never started and cost nothing.'
          : msg,
      );
    }
    setLive(null);
    await load();
  };

  const candidates: DiscoveryCandidate[] = latest?.status === 'done' ? (latest.result?.candidates ?? []) : [];

  return (
    <Card
      title="Discovery — let the bot search for rules"
      subtitle="Capped auto-discovery: up to 60 parameter variations per pair (hard cap 120), scored on history before the last 180 days, kept only if they ALSO survive the sealed 180-day validation window. It only suggests rules — you still write the frozen rule set and it still gets its one-shot backtest. No survivors is a valid answer."
      action={
        <button className={btnPrimary} disabled={running} onClick={() => void runDiscovery()}>
          Run discovery
        </button>
      }
    >
      <div className="space-y-4 p-5">
        <div className="flex flex-wrap items-center gap-3">
          <label className="space-y-1 text-xs text-slate-400">
            Strategy to search
            <select className={inputCls} value={strategy} onChange={(e) => setStrategy(e.target.value as StrategyId)}>
              {STRATEGIES.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.label}
                </option>
              ))}
            </select>
          </label>
          <p className="max-w-xl text-xs text-slate-500">
            Search cost: a few minutes in the background (history download + up to {DISCOVERY_DEFAULT_CANDIDATES} candidates × 5 pairs,
            cap {DISCOVERY_MAX_CANDIDATES} per pair). Risk is fixed and never searched: USD 2/trade, USD 10 cap, RR ≥ 2,
            flat by 21:00 Lagos.
          </p>
        </div>

        {live && <p className="rounded-lg border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-sm text-sky-200">{live}</p>}
        {error && (
          <p role="alert" className="whitespace-pre-line rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-200">
            {error}
          </p>
        )}

        {latest && (
          <p className="text-xs text-slate-500">
            Latest run for this strategy: {latest.status.toUpperCase()}
            {latest.status === 'done' && latest.result
              ? ` · ${latest.result.complete ? 'complete' : 'PARTIAL — stopped early on the time budget'} · ${latest.result.perPair
                  .map((p) => `${p.symbol}: ${p.evaluated} tried`)
                  .join(', ')}`
              : latest.status === 'running'
                ? ` · ${latest.progress}%`
                : ''}
            {latest.error ? ` · ${latest.error}` : ''}
          </p>
        )}
        {latest?.status === 'done' && latest.result?.note && (
          <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-200">{latest.result.note}</p>
        )}

        {latest?.status === 'done' && candidates.length === 0 && (
          <p className="rounded-lg border border-slate-800 bg-slate-900/50 px-3 py-2 text-sm text-slate-300">
            No candidate survived both gates for this strategy. Do not loosen the gates to force one — try another
            strategy, or keep the manual rules.
          </p>
        )}

        {candidates.length > 0 && (
          <div className="space-y-3">
            {candidates.map((c, i) => (
              <div key={`${c.strategy}-${i}`} className="space-y-2 rounded-lg border border-slate-800 p-3">
                <p className="text-sm font-medium text-slate-200">
                  #{i + 1} · {c.pooled ? `Pooled across ${c.pairs.join(', ')}` : `On ${c.pairs[0] as string}`}
                  <span className="ml-2 rounded-md bg-teal-500/15 px-2 py-0.5 text-xs font-medium text-teal-300">
                    {c.pooled ? 'POOLED' : 'PER-PAIR'}
                  </span>
                </p>
                <p className="text-xs text-slate-400">
                  Parameters (non-default): <span className="text-slate-200">{nonDefaultParams(c.params)}</span>
                </p>
                <p className="text-xs text-slate-400">
                  In-sample: <span className="text-slate-200">{fmtMetrics(c.inSample)}</span>
                </p>
                <p className="text-xs text-slate-400">
                  Validation (sealed 180 days): <span className="text-slate-200">{fmtMetrics(c.validation)}</span>
                </p>
                <div className="flex flex-wrap gap-2">
                  {c.pairs.map((sym) => (
                    <button
                      key={sym}
                      className={btnGhost}
                      disabled={running}
                      onClick={() => onUseCandidate(c.strategy, sym, c.params, discoveryReasonText(c))}
                    >
                      Use this rule for {sym}
                    </button>
                  ))}
                </div>
              </div>
            ))}
            <p className="text-xs text-slate-500">
              “Use this rule” prefills the rule form below with these exact parameters and a reason stating the
              in-sample + validation numbers. Writing the rules still freezes them, and the one-shot backtest still
              judges them — a discovery suggestion is not a pass.
            </p>
          </div>
        )}
      </div>
    </Card>
  );
}
