'use client';

import { useState } from 'react';
import { apiFetch } from '@/lib/api';
import type { BrokerAccountOption, BrokerStatus } from '@/types/api';
import { Card, btnGhost, btnPrimary, inputCls } from './ui';

export default function ConnectionPanel({
  status,
  onChanged,
}: {
  status: BrokerStatus | null;
  onChanged: () => void;
}) {
  const [token, setToken] = useState('');
  const [refreshToken, setRefreshToken] = useState('');
  const [accounts, setAccounts] = useState<BrokerAccountOption[] | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setMessage(null);
    try {
      await fn();
    } catch (err) {
      setMessage({ kind: 'error', text: err instanceof Error ? err.message : 'Something went wrong' });
    } finally {
      setBusy(false);
    }
  };

  const findAccounts = () =>
    run(async () => {
      const res = await apiFetch<{ accounts: BrokerAccountOption[] }>('broker', {
        method: 'POST',
        body: { action: 'list-accounts', accessToken: token },
      });
      setAccounts(res.accounts);
      const wantLive = status?.environment === 'live';
      setSelected(res.accounts.find((a) => a.isLive === wantLive)?.accountId ?? null);
      if (res.accounts.length === 0) setMessage({ kind: 'error', text: 'No trading accounts found for this token.' });
    });

  const save = () =>
    run(async () => {
      await apiFetch('broker', {
        method: 'POST',
        body: { action: 'save', accessToken: token, refreshToken: refreshToken || undefined, accountId: selected },
      });
      setToken('');
      setRefreshToken('');
      setAccounts(null);
      setMessage({ kind: 'ok', text: 'Connected. Your account data is now available on the Overview tab.' });
      onChanged();
    });

  const sendTestEmail = () =>
    run(async () => {
      const res = await apiFetch<{ to: string }>('notify-test', { method: 'POST', body: {} });
      setMessage({ kind: 'ok', text: `Test email sent to ${res.to}. Check your inbox (and spam).` });
    });

  const disconnect = () =>
    run(async () => {
      await apiFetch('broker', { method: 'POST', body: { action: 'disconnect' } });
      setMessage({ kind: 'ok', text: 'Disconnected.' });
      onChanged();
    });

  const env = status?.environment ?? 'demo';

  return (
    <div className="grid gap-6 lg:grid-cols-5">
      <Card
        className="lg:col-span-3"
        title="Connect cTrader (Pepperstone)"
        subtitle={`Server mode: ${env.toUpperCase()}. Only ${env} accounts can be saved.`}
      >
        <div className="space-y-5 p-5">
          {status && !status.appCredentialsSet && (
            <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-200">
              CTRADER_CLIENT_ID / CTRADER_CLIENT_SECRET are not set on the server yet. Add them in Netlify, then redeploy.
            </p>
          )}
          {status && !status.encryptionKeySet && (
            <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-200">
              TOKEN_ENCRYPTION_KEY is not set on the server, so tokens can&apos;t be saved yet.
            </p>
          )}

          <div className="space-y-2">
            <label htmlFor="token" className="text-sm font-medium text-slate-200">Access token</label>
            <input
              id="token"
              type="password"
              autoComplete="off"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="Paste the access token from the cTrader Open API playground"
              className={inputCls}
            />
            <input
              type="password"
              autoComplete="off"
              value={refreshToken}
              onChange={(e) => setRefreshToken(e.target.value)}
              placeholder="Refresh token (optional)"
              className={inputCls}
            />
            <button className={btnGhost} disabled={busy || !token.trim()} onClick={() => void findAccounts()}>
              {busy && !accounts ? 'Looking up…' : 'Find my accounts'}
            </button>
          </div>

          {accounts && accounts.length > 0 && (
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium text-slate-200">Choose an account</legend>
              {accounts.map((a) => {
                const allowed = a.isLive === (env === 'live');
                return (
                  <label
                    key={a.accountId}
                    className={`flex cursor-pointer items-center gap-3 rounded-lg border px-4 py-3 text-sm ${
                      selected === a.accountId ? 'border-emerald-500 bg-emerald-500/5' : 'border-slate-700'
                    } ${allowed ? '' : 'opacity-50'}`}
                  >
                    <input
                      type="radio"
                      name="account"
                      disabled={!allowed}
                      checked={selected === a.accountId}
                      onChange={() => setSelected(a.accountId)}
                    />
                    <span className="flex-1">
                      {a.broker ?? 'cTrader'} · login {a.login ?? '—'}
                      <span className="block text-xs text-slate-500">cTID account {a.accountId}</span>
                    </span>
                    <span className={`rounded-md px-2 py-0.5 text-xs font-semibold ${a.isLive ? 'bg-rose-500/15 text-rose-300' : 'bg-sky-500/15 text-sky-300'}`}>
                      {a.isLive ? 'LIVE' : 'DEMO'}
                    </span>
                  </label>
                );
              })}
              <button className={btnPrimary} disabled={busy || selected === null} onClick={() => void save()}>
                {busy ? 'Saving…' : 'Verify & save connection'}
              </button>
            </fieldset>
          )}

          {message && (
            <p
              role={message.kind === 'error' ? 'alert' : 'status'}
              className={`rounded-lg border px-3 py-2 text-sm ${
                message.kind === 'error'
                  ? 'border-rose-500/30 bg-rose-500/10 text-rose-200'
                  : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
              }`}
            >
              {message.text}
            </p>
          )}
        </div>
      </Card>

      <div className="space-y-6 lg:col-span-2">
        <Card title="Status">
          <div className="space-y-3 p-5 text-sm">
            <p className="flex items-center gap-2">
              <span className={`h-2 w-2 rounded-full ${status?.configured ? 'bg-emerald-400' : 'bg-slate-600'}`} />
              {status?.configured ? 'Connected' : 'Not connected'}
            </p>
            {status?.configured && (
              <>
                <p className="text-slate-400">
                  Account {status.accountId} · stored in {status.source === 'database' ? 'encrypted database' : 'server environment variables'}
                </p>
                {status.source === 'database' && (
                  <button className={btnGhost} disabled={busy} onClick={() => void disconnect()}>Disconnect</button>
                )}
              </>
            )}
          </div>
        </Card>

        <Card title="Email alerts" subtitle="A message when the market opens on Sunday and the bot starts working.">
          <div className="space-y-3 p-5 text-sm text-slate-400">
            <button className={btnGhost} disabled={busy} onClick={() => void sendTestEmail()}>
              Send me a test email
            </button>
          </div>
        </Card>

        <Card title="How to get your access token">
          <ol className="list-decimal space-y-2 p-5 pl-9 text-sm text-slate-400">
            <li>In cTrader (Pepperstone), open your cTID settings and make sure Open API access is enabled.</li>
            <li>Register an app at <span className="text-slate-200">openapi.ctrader.com</span> to get a Client ID and Secret. Put them in Netlify as <code className="text-slate-300">CTRADER_CLIENT_ID</code> and <code className="text-slate-300">CTRADER_CLIENT_SECRET</code>.</li>
            <li>Use the app&apos;s <span className="text-slate-200">Playground</span> to authorize your cTID with the <em>trading</em> scope and copy the access token (and refresh token).</li>
            <li>Paste it here, pick your demo account, and save.</li>
          </ol>
        </Card>
      </div>
    </div>
  );
}
