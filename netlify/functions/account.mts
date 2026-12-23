import { CTraderClient } from '../lib/ctrader';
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
import type { AccountSnapshot } from '../../types/api';

// HTTP function: GET /.netlify/functions/account  (Authorization: Bearer <supabase jwt>)
// Returns live balance, equity, open positions and recent closed trades from cTrader.

const BUDGET_MS = 9_000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export default async function handler(req: Request): Promise<Response> {
  if (req.method !== 'GET') return json({ error: 'method_not_allowed' }, 405);

  let client: CTraderClient | undefined;
  try {
    const db = createAdminClient();
    const userId = await authenticate(req, db);
    if (!userId) return json({ error: 'unauthorized', message: 'Please sign in again.' }, 401);

    const environment = getEnvironment();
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

    const now = Date.now();
    const [trader, symbols, positions, recent, older] = await Promise.all([
      client.getTrader(),
      client.listSymbols(),
      client.getOpenPositions(),
      client.getClosingDeals(now - WEEK_MS, now),
      client.getClosingDeals(now - 2 * WEEK_MS, now - WEEK_MS),
    ]);

    // Nice-to-have data: degrade gracefully instead of failing the whole snapshot.
    const [assets, unrealized] = await Promise.all([
      client.getAssetNames().catch(() => new Map<number, string>()),
      positions.length > 0 ? client.getUnrealizedPnl().catch(() => null) : Promise.resolve(new Map<string, number>()),
    ]);

    const symbolName = new Map<number, string>();
    for (const [name, id] of symbols) symbolName.set(id, name);
    const nameOf = (id: number | null): string => (id !== null ? (symbolName.get(id) ?? `#${id}`) : '—');

    const unrealizedPnl = unrealized ? [...unrealized.values()].reduce((a, b) => a + b, 0) : null;
    const equity = unrealizedPnl === null ? null : trader.balance + unrealizedPnl;
    const usedMargin = positions.reduce((sum, p) => sum + p.usedMargin, 0);
    const freeMargin = equity === null ? null : equity - usedMargin;
    const marginLevel = equity !== null && usedMargin > 0 ? (equity / usedMargin) * 100 : null;

    const history = [...recent, ...older]
      .sort((a, b) => (b.executionTimestamp ?? 0) - (a.executionTimestamp ?? 0))
      .slice(0, 100)
      .map((d) => ({
        positionId: d.positionId,
        symbol: nameOf(d.symbolId),
        side: d.side,
        volumeUnits: d.volumeUnits,
        entryPrice: d.entryPrice,
        exitPrice: d.executionPrice,
        pnl: Math.round(d.pnl * 100) / 100,
        closedAt: d.executionTimestamp,
      }));

    const snapshot: AccountSnapshot = {
      environment,
      fetchedAt: new Date().toISOString(),
      account: {
        balance: trader.balance,
        equity,
        unrealizedPnl,
        usedMargin,
        freeMargin,
        marginLevel,
        currency: (trader.depositAssetId !== null ? assets.get(trader.depositAssetId) : undefined) ?? '',
        leverage: trader.leverage,
        login: trader.login,
        broker: trader.broker,
      },
      positions: positions.map((p) => ({
        positionId: p.positionId,
        symbol: nameOf(p.symbolId),
        side: p.side,
        volumeUnits: p.volumeUnits,
        entryPrice: p.entryPrice,
        stopLoss: p.stopLoss,
        takeProfit: p.takeProfit,
        swap: p.swap,
        commission: p.commission,
        unrealizedPnl: unrealized?.get(p.positionId) ?? null,
        openedAt: p.openedAt,
      })),
      history,
      realizedPnl14d: Math.round(history.reduce((sum, d) => sum + d.pnl, 0) * 100) / 100,
    };

    return json(snapshot);
  } catch (err) {
    if (err instanceof NotConnectedError) return json({ error: 'not_connected', message: err.message }, 409);
    console.error(JSON.stringify({ level: 'error', fn: 'account', error: errMsg(err) }));
    return json({ error: 'upstream_error', message: errMsg(err) }, 502);
  } finally {
    client?.close();
  }
}
