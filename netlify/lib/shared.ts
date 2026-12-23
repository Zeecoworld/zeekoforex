import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import WebSocket from 'ws';
import { decryptSecret, encryptSecret } from './crypto';
import { ensureFreshToken, needsRefresh } from './oauth';
import type { BrokerConfigRow, BrokerEnvironment } from '../../types/trading';

export interface Credentials {
  accountId: number;
  accessToken: string;
}

/** Thrown when a user has no broker connection for the active environment. */
export class NotConnectedError extends Error {
  constructor(environment: BrokerEnvironment) {
    super(`No ${environment} cTrader account is connected yet`);
    this.name = 'NotConnectedError';
  }
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

export function getEnvironment(): BrokerEnvironment {
  const value = (process.env.CTRADER_ENVIRONMENT ?? 'demo').toLowerCase();
  if (value !== 'demo' && value !== 'live') {
    throw new Error(`CTRADER_ENVIRONMENT must be "demo" or "live", got "${value}"`);
  }
  return value;
}

type RealtimeTransport = NonNullable<NonNullable<NonNullable<Parameters<typeof createClient>[2]>['realtime']>['transport']>;

export function createAdminClient(): SupabaseClient {
  return createClient(requireEnv('NEXT_PUBLIC_SUPABASE_URL'), requireEnv('SUPABASE_SERVICE_ROLE_KEY'), {
    auth: { persistSession: false, autoRefreshToken: false },
    // Node < 22 has no native WebSocket, and supabase-js throws at client creation without one.
    // Supplying `ws` makes this work on any Node version the functions runtime uses.
    realtime: { transport: WebSocket as unknown as RealtimeTransport },
  });
}

/** Verifies the caller's Supabase JWT (Authorization: Bearer ...) and returns their user id. */
export async function authenticate(req: Request, db: SupabaseClient): Promise<string | null> {
  const header = req.headers.get('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) return null;
  const { data, error } = await db.auth.getUser(token);
  return error || !data.user ? null : data.user.id;
}

/**
 * Per-user credentials come from user_broker_config (encrypted). The env-var credentials
 * are used only for the user named in CTRADER_OWNER_USER_ID, so one account's token can
 * never be used for another user's strategies.
 */
export async function resolveCredentials(
  db: SupabaseClient,
  userId: string,
  environment: BrokerEnvironment,
): Promise<Credentials> {
  const { data, error } = await db
    .from('ct_user_broker_config')
    .select('ctid_trader_account_id, access_token_enc, refresh_token_enc, token_expires_at')
    .eq('user_id', userId)
    .eq('environment', environment)
    .maybeSingle();
  if (error) throw new Error(`broker config lookup failed: ${error.message}`);

  if (data) {
    const row = data as BrokerConfigRow;
    let accessToken = decryptSecret(row.access_token_enc);
    // OAuth refresh: rotate before expiry when a refresh token is stored; persist encrypted pair.
    if (row.refresh_token_enc && row.token_expires_at && needsRefresh(Date.parse(row.token_expires_at), Date.now())) { // unknown expiry: keep manual token working; set expiry on save to enable rotation
      const fresh = await ensureFreshToken(
        {
          load: async () => ({ accessToken, refreshToken: decryptSecret(row.refresh_token_enc as string), expiresAt: row.token_expires_at ? Date.parse(row.token_expires_at) : null }),
          save: async (t) => {
            const { error: saveError } = await db.from('ct_user_broker_config').update({
              access_token_enc: encryptSecret(t.accessToken),
              refresh_token_enc: encryptSecret(t.refreshToken),
              token_expires_at: t.expiresAt ? new Date(t.expiresAt).toISOString() : null,
            }).eq('user_id', userId).eq('environment', environment);
            if (saveError) throw new Error(`token refresh save failed: ${saveError.message}`);
          },
        },
        { clientId: requireEnv('CTRADER_CLIENT_ID'), clientSecret: requireEnv('CTRADER_CLIENT_SECRET') },
      );
      accessToken = fresh.accessToken;
    }
    return { accountId: Number(row.ctid_trader_account_id), accessToken };
  }

  if (
    process.env.CTRADER_OWNER_USER_ID === userId &&
    process.env.CTRADER_ACCOUNT_ID &&
    process.env.CTRADER_ACCESS_TOKEN
  ) {
    const accountId = Number(process.env.CTRADER_ACCOUNT_ID);
    if (!Number.isInteger(accountId)) throw new Error('CTRADER_ACCOUNT_ID must be an integer');
    return { accountId, accessToken: process.env.CTRADER_ACCESS_TOKEN };
  }

  throw new NotConnectedError(environment);
}

export function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}
