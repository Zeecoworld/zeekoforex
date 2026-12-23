import type { Config } from '@netlify/functions';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getMarketStatus } from '../lib/market-hours';
import { CTraderClient } from '../lib/ctrader';
import { runMandateStrategy, mandateHousekeeping } from '../lib/mandate-scan';
import { evaluateDemoClearance, MANDATE_SYMBOLS, type DemoTrade } from '../../lib/pipeline';
import { median } from '../../lib/spread';
import { createAdminClient, errMsg, getEnvironment, json, requireEnv, resolveCredentials } from '../lib/shared';
import type {
  BrokerEnvironment,
  StrategyConfig,
  Trade,
} from '../../types/trading';

// ---------------------------------------------------------------------
// Schedule: every 5 minutes (UTC). Scheduled functions only run on the
// published production deploy, and are capped at 30 seconds of runtime.
// ---------------------------------------------------------------------
export const config: Config = { schedule: '*/5 * * * *' };

// The ONLY engines are the 3 strategies (netlify/lib/two-strategies.ts) under Isaac's
// mandate (netlify/lib/mandate.ts): USD 2/trade, USD 10 total, USD 9,990
// floor, USD 50 daily profit lock, RR >= 1:2, 7 majors, pending limits with
// verified expiry, 30-minute news blackout, Lagos 09:00-21:00, no weekend
// holding — plus the safety-first guardrails (spread vs p90, daily
// loss-streak pause, USD-direction cap, intraday drawdown pause).
const RUNTIME_BUDGET_MS = 24_000; // leave headroom under the 30s platform limit
const MIN_TIME_PER_STRATEGY_MS = 3_000;
const MAX_DEAL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000; // cTrader deal-list max window
const SPREAD_SAMPLE_MS = 5_000; // one live-quote sample per cycle, for the spread guard

interface RunContext {
  db: SupabaseClient;
  client: CTraderClient;
  symbols: Map<string, number>;
  environment: BrokerEnvironment;
  now: Date;
  balance: number;
  /** Account currency name (e.g. EUR), or null if cTrader didn't tell us. */
  currency: string | null;
  /** Current spread per mandate pair, median bid/ask in PRICE units (empty when the sample failed). */
  currentSpreads: Map<string, number>;
}

// ---------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------
export default async function handler(): Promise<Response> {
  const startedAt = Date.now();
  const deadlineAt = startedAt + RUNTIME_BUDGET_MS;
  const now = new Date(startedAt);

  // 1. Market hours guard
  const market = getMarketStatus(now);
  if (!market.open) {
    log('info', 'market closed, idling', { reason: market.reason, reopensAt: market.reopensAt?.toISOString() });
    return json({ status: 'idle', reason: market.reason, reopensAt: market.reopensAt?.toISOString() });
  }

  let db: SupabaseClient;
  let environment: BrokerEnvironment;
  try {
    db = createAdminClient();
    environment = getEnvironment();
  } catch (err) {
    log('error', 'misconfigured environment', { error: errMsg(err) });
    return json({ status: 'misconfigured', error: errMsg(err) }, 500);
  }

  // Safety lock: real-money orders need an explicit opt-in.
  if (environment === 'live' && process.env.ALLOW_LIVE_TRADING !== 'true') {
    const message = 'Live trading is locked. Set ALLOW_LIVE_TRADING=true in Netlify to allow real-money orders.';
    log('error', message);
    await db
      .from('ct_strategy_configs')
      .update({ last_run_at: now.toISOString(), last_run_status: `locked: ${message}`.slice(0, 500) })
      .eq('is_running', true);
    return json({ status: 'locked', reason: message });
  }

  // 2. Active strategies
  const { data, error } = await db.from('ct_strategy_configs').select('*').eq('is_running', true);
  if (error) {
    log('error', 'failed to load strategies', { error: error.message });
    return json({ status: 'error', error: error.message }, 500);
  }
  const active = (data ?? []) as StrategyConfig[];
  if (active.length === 0) {
    log('info', 'no running strategies');
    return json({ status: 'ok', strategies: 0 });
  }

  // 3. One broker connection per user, strategies run sequentially
  const byUser = new Map<string, StrategyConfig[]>();
  for (const s of active) byUser.set(s.user_id, [...(byUser.get(s.user_id) ?? []), s]);

  const results: Array<{ strategyId: string; status: string }> = [];

  for (const [userId, strategies] of byUser) {
    try {
      results.push(...(await runForUser(db, environment, userId, strategies, now, deadlineAt)));
    } catch (err) {
      const status = `error: ${errMsg(err)}`.slice(0, 500);
      log('error', 'user run failed', { userId, error: errMsg(err) });
      for (const s of strategies) {
        await db
          .from('ct_strategy_configs')
          .update({ last_run_at: now.toISOString(), last_run_status: status })
          .eq('id', s.id);
        results.push({ strategyId: s.id, status });
      }
    }
  }

  log('info', 'cycle complete', { environment, durationMs: Date.now() - startedAt, results });
  return json({ status: 'ok', environment, results });
}

// ---------------------------------------------------------------------
// Per-user orchestration
// ---------------------------------------------------------------------
async function runForUser(
  db: SupabaseClient,
  environment: BrokerEnvironment,
  userId: string,
  strategies: StrategyConfig[],
  now: Date,
  deadlineAt: number,
): Promise<Array<{ strategyId: string; status: string }>> {
  const creds = await resolveCredentials(db, userId, environment);

  const client = await CTraderClient.connect({
    environment,
    clientId: requireEnv('CTRADER_CLIENT_ID'),
    clientSecret: requireEnv('CTRADER_CLIENT_SECRET'),
    accessToken: creds.accessToken,
    accountId: creds.accountId,
    deadlineAt,
  });

  try {
    const [symbols, trader, assets] = await Promise.all([
      client.listSymbols(),
      client.getTrader(),
      client.getAssetNames().catch(() => new Map<number, string>()),
    ]);
    const ctx: RunContext = {
      db,
      client,
      symbols,
      environment,
      now,
      balance: trader.balance,
      currency: (trader.depositAssetId !== null ? assets.get(trader.depositAssetId) : undefined) ?? null,
      currentSpreads: new Map(),
    };

    await syncClosedTrades(ctx, userId);
    // One live-quote sample per cycle for the spread guard (mandate-scan
    // refuses to trade a pair it has no current reading for).
    ctx.currentSpreads = await sampleCurrentSpreads(ctx);

    const out: Array<{ strategyId: string; status: string }> = [];
    for (const strategy of strategies) {
      if (Date.now() > deadlineAt - MIN_TIME_PER_STRATEGY_MS) {
        out.push({ strategyId: strategy.id, status: 'deferred: out of time budget' });
        continue;
      }
      out.push({ strategyId: strategy.id, status: await runStrategy(ctx, strategy) });
    }
    return out;
  } finally {
    client.close();
  }
}

/**
 * Median bid/ask spread seen in a short live-quote window, per mandate pair,
 * in PRICE units. A failure returns an empty map: the spread guard then
 * refuses trades (fail closed) instead of trading blind.
 */
async function sampleCurrentSpreads(ctx: RunContext): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  try {
    const wanted: Array<{ symbol: string; id: number }> = [];
    for (const symbol of MANDATE_SYMBOLS) {
      const id = ctx.symbols.get(symbol);
      if (id !== undefined) wanted.push({ symbol, id });
    }
    if (wanted.length === 0) return out;
    const observed = await ctx.client.sampleSpreads(
      wanted.map((w) => w.id),
      SPREAD_SAMPLE_MS,
    );
    for (const w of wanted) {
      const spreads = observed.get(w.id) ?? [];
      if (spreads.length === 0) continue;
      out.set(w.symbol, median(spreads));
    }
  } catch (err) {
    log('error', 'spread sample failed; guard will refuse trades without a reading', { error: errMsg(err) });
  }
  return out;
}

async function runStrategy(ctx: RunContext, strategy: StrategyConfig): Promise<string> {
  let status: string;
  try {
    status = await evaluateAndTrade(ctx, strategy);
  } catch (err) {
    status = `error: ${errMsg(err)}`;
    log('error', 'strategy failed', { strategyId: strategy.id, error: errMsg(err) });
  }

  const { error } = await ctx.db
    .from('ct_strategy_configs')
    .update({ last_run_at: ctx.now.toISOString(), last_run_status: status.slice(0, 500) })
    .eq('id', strategy.id);
  if (error) log('error', 'failed to write strategy status', { strategyId: strategy.id, error: error.message });

  return status;
}

async function evaluateAndTrade(ctx: RunContext, strategy: StrategyConfig): Promise<string> {
  const { client } = ctx;

  // Three strategies only. Retired Model A/B strategies never trade.
  if (strategy.parameters?.mode !== 'two_strategy') {
    return 'pipeline_gate: not a two-strategy mandate strategy (Model A/B retired); switch it off';
  }
  // Pipeline gate: rules -> backtest PASS -> demo -> (only then) small live. Checked on every run, so a
  // strategy that was switched on before the gates existed, or whose evidence is missing, never places an order.
  const blocked = await pipelineGate(ctx, strategy);
  if (blocked) return blocked;

  const pnlMap = await client.getUnrealizedPnl().catch(() => new Map<string, number>());
  const equity = ctx.balance + [...pnlMap.values()].reduce((a, b) => a + b, 0);
  const house = await mandateHousekeeping(ctx, equity).catch((e: unknown) => [`housekeeping error: ${errMsg(e)}`]);
  if (house.length) log('info', 'mandate housekeeping', { house });
  return runMandateStrategy(ctx, strategy);
}

// ---------------------------------------------------------------------
// Pipeline gate (see lib/pipeline.ts)
// ---------------------------------------------------------------------
/** Returns a "pipeline_gate: ..." status when this strategy is not allowed to trade in this environment, else null. */
async function pipelineGate(ctx: RunContext, strategy: StrategyConfig): Promise<string | null> {
  const { db, environment, now } = ctx;

  if (!strategy.rule_set_id) {
    return 'pipeline_gate: not built from backtested two-strategy rules. Switch it off and build one in Research pipeline.';
  }

  const { data: jobs, error: jobError } = await db
    .from('ct_backtest_jobs')
    .select('result')
    .eq('user_id', strategy.user_id)
    .eq('status', 'done')
    .eq('params->>ruleSetId', strategy.rule_set_id)
    .order('created_at', { ascending: false })
    .limit(1);
  if (jobError) throw new Error(`pipeline check failed: ${jobError.message}`);
  const verdict = ((jobs ?? [])[0] as { result?: { verdict?: string } } | undefined)?.result?.verdict;
  if (verdict !== 'PASS') return 'pipeline_gate: these rules have no passing mandate backtest';

  if (environment === 'live') {
    const { data: demo, error: demoError } = await db
      .from('ct_trades')
      .select('pnl, status, opened_at, closed_at')
      .eq('strategy_id', strategy.id)
      .eq('environment', 'demo')
      .limit(2000);
    if (demoError) throw new Error(`pipeline check failed: ${demoError.message}`);
    const clearance = evaluateDemoClearance((demo ?? []) as DemoTrade[], now);
    if (!clearance.cleared) {
      const missing = clearance.checks.filter((c) => !c.ok).map((c) => `${c.label} (${c.detail})`);
      return `pipeline_gate: not cleared for live yet. Demo needs: ${missing.join('; ')}`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------
// Reconciliation: mark DB "open" trades closed when the broker no longer holds them
// ---------------------------------------------------------------------
async function syncClosedTrades(ctx: RunContext, userId: string): Promise<void> {
  const { db, client, environment } = ctx;

  const { data, error } = await db
    .from('ct_trades')
    .select('id, broker_position_id, opened_at')
    .eq('user_id', userId)
    .eq('environment', environment)
    .eq('status', 'open');
  if (error) throw new Error(`reconcile query failed: ${error.message}`);

  const openTrades = (data ?? []) as Array<Pick<Trade, 'id' | 'broker_position_id' | 'opened_at'>>;
  if (openTrades.length === 0) return;

  const livePositions = await client.getOpenPositionIds();
  const finished = openTrades.flatMap((t) =>
    t.broker_position_id && !livePositions.has(t.broker_position_id)
      ? [{ id: t.id, positionId: t.broker_position_id, openedAt: t.opened_at }]
      : [],
  );
  if (finished.length === 0) return;

  const to = Date.now();
  const oldestOpen = Math.min(...finished.map((t) => (t.openedAt ? Date.parse(t.openedAt) : to)));
  const from = Math.max(oldestOpen - 60_000, to - MAX_DEAL_WINDOW_MS);
  const deals = await client.getClosingDeals(from, to);
  const dealByPosition = new Map(deals.map((d) => [d.positionId, d]));

  for (const t of finished) {
    const deal = dealByPosition.get(t.positionId);
    const closedAt = deal?.executionTimestamp ? new Date(deal.executionTimestamp) : new Date();
    const { error: updateError } = await db
      .from('ct_trades')
      .update({
        status: 'closed',
        exit_price: deal?.executionPrice ?? null,
        pnl: deal ? Math.round(deal.pnl * 100) / 100 : null,
        closed_at: closedAt.toISOString(),
      })
      .eq('id', t.id);
    if (updateError) log('error', 'failed to close trade row', { tradeId: t.id, error: updateError.message });
  }
}

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------
function log(level: 'info' | 'error', message: string, extra: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ level, message, ...extra });
  if (level === 'error') console.error(line);
  else console.log(line);
}
