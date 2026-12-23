import type { Config } from '@netlify/functions';
import { getMarketStatus } from '../lib/market-hours';
import { sampleSpreadsForUser } from '../lib/spread-sampler';
import { createAdminClient, errMsg, getEnvironment, json } from '../lib/shared';

// Scheduled every 5 minutes (UTC), like execute-strategy. Scheduled functions only run on the published production
// deploy and are capped at 30 seconds. Each run stores ONE spread reading per mandate pair for every connected user.
export const config: Config = { schedule: '*/5 * * * *' };

const RUNTIME_BUDGET_MS = 24_000;

export default async function handler(): Promise<Response> {
  const now = new Date();
  const market = getMarketStatus(now);
  if (!market.open) return json({ status: 'idle', reason: market.reason });

  const db = createAdminClient();
  const environment = getEnvironment();
  const deadlineAt = Date.now() + RUNTIME_BUDGET_MS;

  const { data, error } = await db.from('ct_user_broker_config').select('user_id').eq('environment', environment);
  if (error) {
    console.error(JSON.stringify({ level: 'error', fn: 'sample-spreads', error: error.message }));
    return json({ status: 'error', error: error.message }, 500);
  }
  const users = new Set<string>(((data ?? []) as Array<{ user_id: string }>).map((r) => r.user_id));
  if (process.env.CTRADER_OWNER_USER_ID) users.add(process.env.CTRADER_OWNER_USER_ID);

  const results: Array<{ userId: string; sampled: number; skipped: string[] } | { userId: string; error: string }> = [];
  for (const userId of users) {
    if (Date.now() > deadlineAt - 8_000) break;
    try {
      const out = await sampleSpreadsForUser(db, userId, environment, deadlineAt);
      results.push({ userId, sampled: out.sampled.length, skipped: out.skipped });
    } catch (err) {
      console.error(JSON.stringify({ level: 'error', fn: 'sample-spreads', userId, error: errMsg(err) }));
      results.push({ userId, error: errMsg(err) });
    }
  }
  return json({ status: 'ok', environment, results });
}
