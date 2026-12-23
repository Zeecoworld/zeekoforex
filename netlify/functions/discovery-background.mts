import type { SupabaseClient } from '@supabase/supabase-js';
import { BAR_PERIOD, CTraderClient } from '../lib/ctrader';
import { fetchHistory } from '../lib/research';
import {
  DISCOVERY_DEFAULT_CANDIDATES,
  DISCOVERY_MAX_CANDIDATES,
  searchDiscovery,
  topCandidatesAcrossPairs,
  type DiscoveryCandidate,
  type DiscoverySearchResult,
} from '../lib/discovery';
import { MANDATE_BACKTEST_MIN_BARS, MANDATE_BACKTEST_YEARS, POOLED_SYMBOLS } from '../../lib/pipeline';
import { SPREAD_LOOKBACK_DAYS, spreadP90From, type SpreadSummaryRow } from '../../lib/spread';
import {
  authenticate,
  createAdminClient,
  errMsg,
  getEnvironment,
  requireEnv,
  resolveCredentials,
} from '../lib/shared';
import type { Bar } from '../lib/bars';
import type { StrategyId } from '../lib/two-strategies';

// Netlify BACKGROUND function (the "-background" suffix): the caller gets an immediate 202 and this keeps running
// for up to 15 minutes. Progress and results are written to ct_discovery_runs, which the dashboard polls.
//
// POST /.netlify/functions/discovery-background   body: { jobId }
//
// Runs the capped auto-discovery search for ONE strategy (all 5 pooled
// pairs, or a single symbol when params.symbol is set). Discovery only
// SUGGESTS candidate rules with in-sample + sealed-validation numbers; it
// never writes rule sets, enables strategies or trades. A candidate still
// needs Isaac to write it as a frozen rule set and pass its one-shot
// backtest. If the 12-minute budget runs out mid-search, the run stores
// the pairs finished so far, marks itself partial, and says so honestly
// instead of pretending the search completed.

const RUNTIME_BUDGET_MS = 12 * 60_000;
const DAY_MS = 86_400_000;
const PERIOD_MS = 900_000; // M15

type DiscoveryJobParams = {
  strategy?: unknown;
  symbol?: unknown;
  seed?: unknown;
  maxCandidates?: unknown;
};

async function update(db: SupabaseClient, jobId: string, patch: Record<string, unknown>): Promise<void> {
  const { error } = await db.from('ct_discovery_runs').update(patch).eq('id', jobId);
  if (error) console.error(JSON.stringify({ level: 'error', fn: 'discovery-background', message: 'job update failed', error: error.message }));
}

export default async function handler(req: Request): Promise<Response> {
  let client: CTraderClient | undefined;
  let db: SupabaseClient | undefined;
  let jobId: string | undefined;

  try {
    db = createAdminClient();
    const userId = await authenticate(req, db);
    const body = (await req.json().catch(() => ({}))) as { jobId?: string };
    jobId = body.jobId;
    if (!userId || !jobId) return new Response('unauthorized', { status: 401 });

    const { data: job, error: jobError } = await db
      .from('ct_discovery_runs')
      .select('id, params, status')
      .eq('id', jobId)
      .eq('user_id', userId)
      .maybeSingle();
    if (jobError || !job || (job as { status: string }).status !== 'queued') return new Response('no job', { status: 404 });

    const params = ((job as { params: DiscoveryJobParams }).params ?? {}) as DiscoveryJobParams;
    const strategy = params.strategy === 'london_breakout' || params.strategy === 'range_mean_reversion' || params.strategy === 'trend_pullback'
      ? (params.strategy as StrategyId)
      : null;
    if (!strategy) throw new Error('Discovery needs one strategy: london_breakout, range_mean_reversion or trend_pullback.');
    const symbols = typeof params.symbol === 'string' && params.symbol
      ? [params.symbol.toUpperCase()]
      : [...POOLED_SYMBOLS];
    for (const s of symbols) {
      if (!POOLED_SYMBOLS.includes(s)) throw new Error(`Discovery only runs on the 5 pooled pairs (${POOLED_SYMBOLS.join(', ')}); got ${s}.`);
    }
    const seed = typeof params.seed === 'number' && Number.isFinite(params.seed) ? Math.floor(params.seed) : 1;
    const maxCandidates = typeof params.maxCandidates === 'number' && Number.isFinite(params.maxCandidates)
      ? Math.max(1, Math.min(DISCOVERY_MAX_CANDIDATES, Math.floor(params.maxCandidates)))
      : DISCOVERY_DEFAULT_CANDIDATES;

    await update(db, jobId, { status: 'running', progress: 1 });
    const deadlineAt = Date.now() + RUNTIME_BUDGET_MS;

    const environment = getEnvironment();
    const creds = await resolveCredentials(db, userId, environment);
    client = await CTraderClient.connect({
      environment,
      clientId: requireEnv('CTRADER_CLIENT_ID'),
      clientSecret: requireEnv('CTRADER_CLIENT_SECRET'),
      accessToken: creds.accessToken,
      accountId: creds.accountId,
      deadlineAt,
    });

    // Measured p90 spread per pair (same source as rule sets); fallback 1.2 pips if the summary is missing.
    const { data: summary } = await db.rpc('ct_spread_summary', {
      p_user: userId,
      p_env: null,
      p_days: SPREAD_LOOKBACK_DAYS,
    });
    const spreadRows = ((summary ?? []) as SpreadSummaryRow[]);
    const spreadFor = (symbol: string): number => {
      const row = spreadRows.find((r) => r.symbol === symbol);
      const spread = spreadP90From(row, 0);
      return spread.ok ? spread.spreadPips : 1.2;
    };

    const symbolsMap = await client.listSymbols();
    const now = Date.now();
    const perPair: DiscoveryCandidate[][] = [];
    const perPairResults: DiscoverySearchResult[] = [];
    let partial = false;
    for (let i = 0; i < symbols.length; i++) {
      const symbol = symbols[i] as string;
      if (Date.now() > deadlineAt - 60_000) {
        // Stop before the platform kills us: store what finished honestly.
        partial = true;
        break;
      }
      await update(db, jobId, { progress: Math.round(((i / symbols.length) * 90)) });
      const symbolId = symbolsMap.get(symbol);
      if (symbolId === undefined) throw new Error(`Symbol ${symbol} not found on this account.`);
      const bars: Bar[] = await fetchHistory(
        client,
        symbolId,
        BAR_PERIOD.M15,
        PERIOD_MS,
        now - MANDATE_BACKTEST_YEARS * 365 * DAY_MS,
        now,
      );
      const fetched = bars.filter((b) => b.time + PERIOD_MS <= now);
      if (fetched.length < MANDATE_BACKTEST_MIN_BARS) {
        throw new Error(`Only ${fetched.length} M15 candles available from your broker for ${symbol}; need at least ${MANDATE_BACKTEST_MIN_BARS}.`);
      }
      const result = searchDiscovery({
        strategy,
        symbol,
        m15Bars: fetched,
        spreadPips: spreadFor(symbol),
        seed,
        maxCandidates,
      });
      perPairResults.push(result);
      perPair.push(result.candidates);
      await update(db, jobId, { progress: Math.round((((i + 1) / symbols.length) * 90)) });
    }

    const top = topCandidatesAcrossPairs(perPair);
    const result = {
      kind: 'discovery' as const,
      strategy,
      symbols,
      seed,
      maxCandidates,
      complete: !partial,
      partial,
      note: partial
        ? `Stopped early on the 12-minute budget after ${perPairResults.length}/${symbols.length} pairs — these candidates come from the finished pairs only. Run it again to cover the rest.`
        : top.length === 0
          ? 'No candidate survived both gates. That is a valid answer — do not loosen the gates to force one.'
          : '',
      perPair: perPairResults.map((r) => ({
        symbol: r.symbol,
        evaluated: r.evaluated,
        inSampleSurvivors: r.inSampleSurvivors,
        rejected: r.rejected,
        note: r.note,
      })),
      candidates: top,
    };
    await update(db, jobId, { status: 'done', progress: 100, result });
    return new Response('done', { status: 200 });
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', fn: 'discovery-background', error: errMsg(err) }));
    if (db && jobId) await update(db, jobId, { status: 'error', error: errMsg(err).slice(0, 500) });
    return new Response('error', { status: 500 });
  } finally {
    client?.close();
  }
}
