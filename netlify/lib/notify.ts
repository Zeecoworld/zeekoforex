import type { BrokerEnvironment, StrategyConfig } from '../../types/trading';

// Email via Brevo's transactional API (free tier is plenty). Requires a verified sender address in Brevo.

export interface EmailConfig {
  apiKey: string;
  fromEmail: string;
  fromName: string;
}

export function emailConfig(): EmailConfig | null {
  const apiKey = process.env.BREVO_API_KEY;
  const fromEmail = process.env.NOTIFY_FROM_EMAIL;
  if (!apiKey || !fromEmail) return null;
  return { apiKey, fromEmail, fromName: process.env.NOTIFY_FROM_NAME ?? 'Trading Bot' };
}

/** Alerts go to NOTIFY_TO_EMAIL when set, otherwise to the user's own login email. */
export function recipientFor(accountEmail: string | undefined): string | undefined {
  const override = process.env.NOTIFY_TO_EMAIL?.trim();
  return override || accountEmail;
}

export async function sendEmail(cfg: EmailConfig, to: string, subject: string, html: string): Promise<void> {
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': cfg.apiKey, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      sender: { name: cfg.fromName, email: cfg.fromEmail },
      to: [{ email: to }],
      subject,
      htmlContent: html,
    }),
  });
  if (!res.ok) throw new Error(`Brevo responded ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

const esc = (v: string): string =>
  v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function marketOpenEmail(args: {
  environment: BrokerEnvironment;
  strategies: StrategyConfig[];
  siteUrl?: string;
  test?: boolean;
}): { subject: string; html: string } {
  const env = args.environment.toUpperCase();
  const running = args.strategies.filter((s) => s.is_running);
  const prefix = args.test ? '[Test] ' : '';

  const body =
    running.length > 0
      ? `<p>The bot is checking the market every 15 minutes and will trade these strategies on your <b>${env}</b> account:</p>
         <ul>${running.map((s) => `<li><b>${esc(s.name)}</b> (${esc(s.symbol)}, ${esc(s.timeframe)})</li>`).join('')}</ul>`
      : `<p>No strategies are switched on, so the bot will stay idle on your <b>${env}</b> account.</p>`;

  const link = args.siteUrl ? `<p><a href="${esc(args.siteUrl)}">Open your dashboard</a></p>` : '';
  const warning =
    args.environment === 'live' ? '<p style="color:#b91c1c"><b>LIVE mode: real money is at risk.</b></p>' : '';

  return {
    subject: `${prefix}Forex market is open: bot active on ${env}`,
    html: `<div style="font-family:system-ui,sans-serif;max-width:520px">
      <h2>Forex market is open</h2>${warning}${body}${link}
      <p style="color:#64748b;font-size:12px">You can switch strategies off anytime on the Strategies tab.</p></div>`,
  };
}

