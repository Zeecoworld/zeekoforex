import type { Config } from '@netlify/functions';
import { getMarketStatus } from '../lib/market-hours';
import { emailConfig, marketOpenEmail, recipientFor, sendEmail } from '../lib/notify';
import { createAdminClient, errMsg, getEnvironment, json } from '../lib/shared';
import type { StrategyConfig } from '../../types/trading';

// The FX week opens Sunday 17:00 New York time = 21:00 UTC (summer) or 22:00 UTC (winter).
// Both hours are scheduled; only the run where the market has JUST opened sends an email.
export const config: Config = { schedule: '0 21,22 * * 0' };

export default async function handler(): Promise<Response> {
  const now = new Date();
  const justOpened = getMarketStatus(now).open && !getMarketStatus(new Date(now.getTime() - 3_600_000)).open;
  if (!justOpened) return json({ status: 'skipped', reason: 'market did not just open' });

  const email = emailConfig();
  if (!email) {
    console.log(JSON.stringify({ level: 'info', message: 'email not configured (BREVO_API_KEY / NOTIFY_FROM_EMAIL)' }));
    return json({ status: 'skipped', reason: 'email not configured' });
  }

  try {
    const db = createAdminClient();
    const environment = getEnvironment();
    const { data, error } = await db.from('ct_strategy_configs').select('*');
    if (error) throw new Error(error.message);

    const byUser = new Map<string, StrategyConfig[]>();
    for (const s of (data ?? []) as StrategyConfig[]) byUser.set(s.user_id, [...(byUser.get(s.user_id) ?? []), s]);

    let sent = 0;
    for (const [userId, strategies] of byUser) {
      const { data: userData, error: userError } = await db.auth.admin.getUserById(userId);
      const to = recipientFor(userData?.user?.email);
      if (userError || !to) continue;
      const { subject, html } = marketOpenEmail({ environment, strategies, siteUrl: process.env.URL });
      try {
        await sendEmail(email, to, subject, html);
        sent++;
      } catch (err) {
        console.error(JSON.stringify({ level: 'error', message: 'email send failed', userId, error: errMsg(err) }));
      }
    }
    return json({ status: 'ok', sent });
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', message: 'market-open notify failed', error: errMsg(err) }));
    return json({ status: 'error', error: errMsg(err) }, 500);
  }
}
