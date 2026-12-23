import type { SupabaseClient } from '@supabase/supabase-js';
import { BAR_PERIOD, CTraderClient } from '../lib/ctrader';
import { fetchHistory } from '../lib/research';
import { strategyFromParameters, strategyParamsFromParameters } from '../lib/two-strategies';
import { intelligenceFromParameters } from '../../lib/pipeline';
import { MAX_RISK_PER_TRADE_USD } from '../lib/mandate';
import { runMandateBacktest, type MandateBacktestResult } from '../lib/mandate-backtest';
import { MANDATE_BACKTEST_MIN_BARS, MANDATE_BACKTEST_YEARS, STUDY_HOLDOUT_DAYS } from '../../lib/pipeline';
import {
  authenticate,
  createAdminClient,
  errMsg,
  getEnvironment,
  requireEnv,
  resolveCredentials,
} from '../lib/shared';
import type { MandateBacktestJobResult, RuleSet } from '../../types/api';
import type { Bar } from '../lib/bars';

// Netlify BACKGROUND function (the "-background" suffix): the caller gets an immediate 202 and this keeps running
// for up to 15 minutes. Progress and results are written to backtest_jobs, which the dashboard polls.
//
// POST /.netlify/functions/backtest-background   body: { jobId }
//
// Mandate only: runs ONE of the 3 strategies over up to 5 years of past
// M15 bars (actual bars/from/to stored in the result; broker may return
// less) under mandate constraints (USD 2 risk, USD 10 cap, Lagos hours,
// flat by 21:00, spread+slippage, sealed 180-day holdout). Top-level
// verdict is worthDemo PASS/FAIL for the database gate.

const RUNTIME_BUDGET_MS = 12 * 60_000;
const DAY_MS = 86_400_000;
const PERIOD_MS = 900_000; // M15

async function update(db: SupabaseClient, jobId: string, patch: Record<string, unknown>): Promise<void> {
  const { error } = await db.from('ct_backtest_jobs').update(patch).eq('id', jobId);
  if (error) console.error(JSON.stringify({ level: 'error', fn: 'backtest-background', message: 'job update failed', error: error.message }));
}

/** "PASS label" / "FAIL label" -> { label, ok, detail: label }. */
function checksFromReasons(reasons: string[]): Array<{ label: string; ok: boolean; detail: string }> {
  return reasons.map((r) => {
    const ok = r.startsWith('PASS ');
    return { label: r.slice(5), ok, detail: r.slice(5) };
  });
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

    // Only run jobs that belong to the caller and haven't started yet.
    const { data: job, error: jobError } = await db
      .from('ct_backtest_jobs')
      .select('id, params, status')
      .eq('id', jobId)
      .eq('user_id', userId)
      .maybeSingle();
    if (jobError || !job || (job as { status: string }).status !== 'queued') return new Response('no job', { status: 404 });

    await update(db, jobId, { status: 'running', progress: 1 });

    // PIPELINE GATE: backtest runs the FROZEN strategy+pair rules; nothing from the browser.
    const ruleSetId = String(((job as { params: { ruleSetId?: unknown } }).params ?? {}).ruleSetId ?? '');
    const { data: ruleRow, error: ruleError } = await db
      .from('ct_rule_sets')
      .select('*')
      .eq('id', ruleSetId)
      .eq('user_id', userId)
      .maybeSingle();
    if (ruleError || !ruleRow) throw new Error('Backtest blocked: no rules found. Write strategy rules first.');
    const rules = ruleRow as RuleSet;
    const strategy = strategyFromParameters(rules.parameters);
    if (rules.kind !== 'mandate' || !strategy || rules.hypothesis !== strategy) {
      throw new Error('Backtest blocked: only the 3 current strategies can be backtested. Model A/B is retired — clear its spent rule sets and write new strategy rules.');
    }

    const environment = getEnvironment();
    const deadlineAt = Date.now() + RUNTIME_BUDGET_MS;
    const creds = await resolveCredentials(db, userId, environment);
    client = await CTraderClient.connect({
      environment,
      clientId: requireEnv('CTRADER_CLIENT_ID'),
      clientSecret: requireEnv('CTRADER_CLIENT_SECRET'),
      accessToken: creds.accessToken,
      accountId: creds.accountId,
      deadlineAt,
    });

    const symbols = await client.listSymbols();
    const symbolId = symbols.get(rules.symbol);
    if (symbolId === undefined) throw new Error(`Symbol ${rules.symbol} not found on this account.`);

    const now = Date.now();
    const database = db;
    const id = jobId;
    const fetched = await fetchHistory(
      client,
      symbolId,
      BAR_PERIOD.M15,
      PERIOD_MS,
      now - MANDATE_BACKTEST_YEARS * 365 * DAY_MS,
      now,
      async (done, total) => update(database, id, { progress: Math.max(1, Math.min(90, Math.round((done / total) * 90))) }),
    );

    const bars: Bar[] = fetched.filter((b) => b.time + PERIOD_MS <= now);
    if (bars.length < MANDATE_BACKTEST_MIN_BARS) {
      throw new Error(`Only ${bars.length} M15 candles available from your broker for ${rules.symbol}; need at least ${MANDATE_BACKTEST_MIN_BARS}.`);
    }
    await update(db, jobId, { progress: 95 });

    // Frozen strategy from the rule set: engine judged = engine traded.
    const spreadPips = Number(rules.spread_pips);
    const intelligence = intelligenceFromParameters(rules.parameters);
    const mandate: MandateBacktestResult = runMandateBacktest({
      symbol: rules.symbol,
      m15Bars: bars,
      spreadPips,
      // The rule set's stored parameters (discovery or manual) are judged
      // exactly as written; absent = defaults. This is what makes a
      // discovery candidate's one-shot backtest meaningful.
      strategyParams: strategyParamsFromParameters(rules.parameters),
      // Intelligence upgrade (when stored on the rule set): the backtest
      // models the direction/quality entry gate and the breakeven /
      // trailing / trend-flip management, so the verdict judges the
      // intelligence version — never the fixed-SL/TP version.
      intelligence: intelligence ?? undefined,
      // Risk follows the mandate constant (USD 2/trade since 2026-12-17,
      // Option 1), so a backtest can never silently run at stale risk.
      riskUsd: MAX_RISK_PER_TRADE_USD,
      // The spread guard uses the same measured p90 the rules were written
      // with: a backtest that assumes a wider spread than p90 refuses entries.
      spreadP90ThresholdPips: spreadPips,
      holdoutDays: STUDY_HOLDOUT_DAYS,
      strategy,
      notes: [
        'News blackout NOT modelled: no free calendar feed covers past dates. The live scan enforces the 30-minute high-impact blackout.',
        'Safety-first guardrails are modelled: spread vs p90, 2-loss daily pause, 1 USD-long + 1 USD-short cap, USD 10 intraday drawdown pause (see guardrailSkips).',
        `History requested: ${MANDATE_BACKTEST_YEARS} years M15; broker returned ${bars.length} bars. Actual from/to in this result — shorter history is reported, not hidden.`,
        'Well-known != profitable: old breakout/mean-reversion studies said NO EDGE (2026-12-11). FAIL = kill this strategy, do not tweak it into a pass.',
      ],
    });

    const result: MandateBacktestJobResult = {
      kind: 'mandate',
      verdict: mandate.verdict.worthDemo.pass ? 'PASS' : 'FAIL',
      checks: checksFromReasons(mandate.verdict.worthDemo.reasons),
      liveChecks: checksFromReasons(mandate.verdict.worthLiveForward.reasons),
      mandate,
      symbol: rules.symbol,
      mode: 'two_strategy',
      strategy,
      timeframe: 'M15',
      days: Math.round(((bars[bars.length - 1] as Bar).time - (bars[0] as Bar).time) / DAY_MS),
      years: MANDATE_BACKTEST_YEARS,
      spreadPips,
      barCount: bars.length,
      from: (bars[0] as Bar).time,
      to: (bars[bars.length - 1] as Bar).time,
      notes: mandate.notes,
    };
    await update(db, jobId, { status: 'done', progress: 100, result });
    return new Response('done', { status: 200 });
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', fn: 'backtest-background', error: errMsg(err) }));
    if (db && jobId) await update(db, jobId, { status: 'error', error: errMsg(err).slice(0, 500) });
    return new Response('error', { status: 500 });
  } finally {
    client?.close();
  }
}
