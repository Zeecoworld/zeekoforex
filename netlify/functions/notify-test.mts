import { emailConfig, marketOpenEmail, recipientFor, sendEmail } from '../lib/notify';
import { authenticate, createAdminClient, errMsg, getEnvironment, json } from '../lib/shared';
import type { StrategyConfig } from '../../types/trading';

// HTTP function: POST /.netlify/functions/notify-test
// Sends the market-open email to the signed-in user right now, so you can verify email setup without waiting for Sunday.

export default async function handler(req: Request): Promise<Response> {
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
  try {
    const db = createAdminClient();
    const userId = await authenticate(req, db);
    if (!userId) return json({ error: 'unauthorized', message: 'Please sign in again.' }, 401);

    const email = emailConfig();
    if (!email) {
      return json({ error: 'server_config', message: 'Email is not set up yet: add BREVO_API_KEY and NOTIFY_FROM_EMAIL in Netlify, then redeploy.' }, 400);
    }

    const { data: userData } = await db.auth.admin.getUserById(userId);
    const to = recipientFor(userData?.user?.email);
    if (!to) return json({ error: 'bad_request', message: 'No email address to send to. Set NOTIFY_TO_EMAIL.' }, 400);

    const { data } = await db.from('ct_strategy_configs').select('*').eq('user_id', userId);
    const { subject, html } = marketOpenEmail({
      environment: getEnvironment(),
      strategies: (data ?? []) as StrategyConfig[],
      siteUrl: process.env.URL,
      test: true,
    });
    await sendEmail(email, to, subject, html);
    return json({ ok: true, to });
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', fn: 'notify-test', error: errMsg(err) }));
    return json({ error: 'upstream_error', message: errMsg(err) }, 502);
  }
}
