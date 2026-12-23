import { CTraderClient } from '../lib/ctrader';
import { HttpCalendarSource, pairBias, type CalendarEvent } from '../lib/fundamentals';
import {
  NotConnectedError,
  authenticate,
  createAdminClient,
  errMsg,
  getEnvironment,
  json,
  requireEnv,
  resolveCredentials,
} from '../lib/shared';
import {
  categorizeSkip,
  lagosTodayLabel,
  summarizeDay,
  type DailySummaryData,
  type StrategyDayRow,
} from '../../lib/daily-summary';
import type { StrategyConfig, Trade } from '../../types/trading';

// HTTP function: GET /.netlify/functions/daily-summary  (Authorization: Bearer <supabase jwt>)
// Today (Lagos day) at a glance: trades taken, wins/losses, realised P/L,
// balance/equity, and per strategy what the bot skipped and why (from each
// strategy's last run status). Read-only: it never places, closes or
// modifies anything. No new env vars; the calendar URL is the existing
// CALENDAR_JSON_URL, and a missing/failed calendar only blanks the bias
// scores — the rest of the summary still loads.

const BUDGET_MS = 9_000;

export default async function handler(req: Request): Promise<Response> {
  if (req.method !== 'GET') return json({ error: 'method_not_allowed' }, 405);

  let client: CTraderClient | undefined;
  try {
    const db = createAdminClient();
    const userId = await authenticate(req, db);
    if (!userId) return json({ error: 'unauthorized', message: 'Please sign in again.' }, 401);

    const environment = getEnvironment();
    const now = Date.now();

    const [{ data: strategyRows }, { data: tradeRows }] = await Promise.all([
      db.from('ct_strategy_configs')
        .select('id, name, symbol, is_running, last_run_status')
        .eq('user_id', userId)
        .order('created_at', { ascending: true }),
      db.from('ct_trades')
        .select('*')
        .eq('user_id', userId)
        .eq('environment', environment)
        .order('created_at', { ascending: false })
        .limit(500),
    ]);
    const strategies = (strategyRows ?? []) as Array<Pick<StrategyConfig, 'id' | 'name' | 'symbol' | 'is_running' | 'last_run_status'>>;
    const trades = (tradeRows ?? []) as Trade[];
    const stats = summarizeDay(trades, now);

    // Calendar for the per-pair surprise-bias scores (advisory context
    // only). The free feed carries no actuals, so these are 0 / neutral
    // in practice — the note says so plainly instead of hiding it.
    let events: CalendarEvent[] = [];
    let calendarOk = false;
    const calendarUrl = process.env.CALENDAR_JSON_URL;
    if (calendarUrl) {
      try {
        const src = new HttpCalendarSource(fetch, calendarUrl);
        events = await src.fetchEvents({ fromMs: now - 14 * 86_400_000, toMs: now + 2 * 86_400_000 });
        calendarOk = events.length > 0;
      } catch {
        calendarOk = false;
      }
    }
    const hasActuals = events.some((e) => e.actual !== null && e.actual !== undefined);
    const biasNote = !calendarUrl
      ? 'Surprise bias neutral — no calendar feed configured (CALENDAR_JSON_URL unset); blackouts are not checked either, so the bot will not trade.'
      : !calendarOk
        ? 'Surprise bias neutral — the calendar feed could not be read; blackouts are not checked, so the bot will not trade.'
        : hasActuals
          ? 'Surprise bias live from the calendar feed (actuals present) — advisory only, it never overrides risk, RR, window or blackout rules.'
          : 'Surprise bias neutral — the free calendar feed carries no actuals, so no bias is computed and none is invented; blackouts still apply.';

    const rows: StrategyDayRow[] = strategies.map((s) => ({
      id: s.id,
      name: s.name,
      symbol: s.symbol,
      isRunning: s.is_running,
      skip: categorizeSkip(s.last_run_status),
      biasScore: calendarOk ? Math.round(pairBias(s.symbol, events, now) * 100) / 100 : null,
    }));

    // Balance/equity from the broker. Nice-to-have: a missing connection
    // blanks the money columns instead of failing the whole summary.
    let balance: number | null = null;
    let equity: number | null = null;
    let currency = '';
    try {
      const deadlineAt = Date.now() + BUDGET_MS;
      const creds = await resolveCredentials(db, userId, environment);
      client = await CTraderClient.connect({
        environment,
        clientId: requireEnv('CTRADER_CLIENT_ID'),
        clientSecret: requireEnv('CTRADER_CLIENT_SECRET'),
        accessToken: creds.accessToken,
        accountId: creds.accountId,
        deadlineAt,
      });
      const [trader, assets, unrealized] = await Promise.all([
        client.getTrader(),
        client.getAssetNames().catch(() => new Map<number, string>()),
        client.getUnrealizedPnl().catch(() => new Map<string, number>()),
      ]);
      balance = trader.balance;
      equity = trader.balance + [...unrealized.values()].reduce((a, b) => a + b, 0);
      currency = (trader.depositAssetId !== null ? assets.get(trader.depositAssetId) : undefined) ?? '';
    } catch (err) {
      if (!(err instanceof NotConnectedError)) {
        console.error(JSON.stringify({ level: 'error', fn: 'daily-summary', error: errMsg(err) }));
      }
    }

    const data: DailySummaryData = {
      dateLabel: lagosTodayLabel(now),
      environment,
      balance,
      equity,
      currency,
      stats,
      strategies: rows,
      biasNote,
    };
    return json(data);
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', fn: 'daily-summary', error: errMsg(err) }));
    return json({ error: 'upstream_error', message: errMsg(err) }, 502);
  } finally {
    client?.close();
  }
}
