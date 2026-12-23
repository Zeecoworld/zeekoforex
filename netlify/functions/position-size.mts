import { CTraderClient, BAR_PERIOD } from '../lib/ctrader';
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
import { quoteToAccountRate } from '../../lib/sizing';
import type { SizingContext } from '../../types/api';

// HTTP function: POST /.netlify/functions/position-size   body: { symbol }
// Returns the pip value (in your account currency) and size limits for one pair. The browser does the maths.

const BUDGET_MS = 9_000;
const DAY_MS = 86_400_000;

export default async function handler(req: Request): Promise<Response> {
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  let client: CTraderClient | undefined;
  try {
    const body = (await req.json().catch(() => ({}))) as { symbol?: string };
    const symbol = String(body.symbol ?? '').replace(/[^A-Za-z]/g, '').toUpperCase();
    if (!/^[A-Z]{6}$/.test(symbol)) {
      return json({ error: 'bad_request', message: 'Use a six-letter currency pair such as EURUSD.' }, 400);
    }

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
    const c = client;

    const [trader, symbols, assets] = await Promise.all([
      c.getTrader(),
      c.listSymbols(),
      c.getAssetNames().catch(() => new Map<number, string>()),
    ]);

    const currency = trader.depositAssetId !== null ? assets.get(trader.depositAssetId) : undefined;
    if (!currency) return json({ error: 'unavailable', message: 'Could not read your account currency from cTrader.' }, 422);

    const symbolId = symbols.get(symbol);
    if (symbolId === undefined) return json({ error: 'bad_request', message: `${symbol} was not found on your account.` }, 400);
    const spec = await c.getSymbolSpec(symbolId);

    const lastPrice = async (id: number): Promise<number | null> => {
      const now = Date.now();
      const bars = await c.getTrendbars(id, BAR_PERIOD.H1, now - 5 * DAY_MS, now);
      return bars.length > 0 ? (bars[bars.length - 1]?.close ?? null) : null;
    };
    const conversion = await quoteToAccountRate(symbol.slice(3), currency, symbols, lastPrice);
    if (!conversion) {
      return json(
        { error: 'unavailable', message: `Could not convert ${symbol.slice(3)} to ${currency}: no usable conversion pair found on your account.` },
        422,
      );
    }

    const pipSize = 10 ** -spec.pipPosition;
    const result: SizingContext = {
      symbol,
      currency,
      balance: trader.balance,
      pipSize,
      pipValuePerUnit: pipSize * conversion.rate,
      minUnits: spec.minVolume / 100,
      maxUnits: spec.maxVolume / 100,
      stepUnits: spec.stepVolume / 100,
      conversion: conversion.via,
    };
    return json(result);
  } catch (err) {
    if (err instanceof NotConnectedError) return json({ error: 'not_connected', message: err.message }, 409);
    console.error(JSON.stringify({ level: 'error', fn: 'position-size', error: errMsg(err) }));
    return json({ error: 'upstream_error', message: errMsg(err) }, 502);
  } finally {
    client?.close();
  }
}
