import { CTraderClient, type BrokerAccount } from '../lib/ctrader';
import { encryptSecret } from '../lib/crypto';
import {
  authenticate,
  createAdminClient,
  errMsg,
  getEnvironment,
  json,
  requireEnv,
} from '../lib/shared';
import type { BrokerStatus } from '../../types/api';
import type { BrokerEnvironment } from '../../types/trading';

// HTTP function: /.netlify/functions/broker
//   GET                                   -> connection status
//   POST { action: 'list-accounts', accessToken }
//   POST { action: 'save', accessToken, accountId, refreshToken? }
//   POST { action: 'disconnect' }

const BUDGET_MS = 9_000;

type Body = {
  action?: string;
  accessToken?: string;
  refreshToken?: string;
  accountId?: number;
};

async function listAccounts(accessToken: string): Promise<BrokerAccount[]> {
  const clientId = requireEnv('CTRADER_CLIENT_ID');
  const clientSecret = requireEnv('CTRADER_CLIENT_SECRET');
  let lastError: unknown;
  // The account list covers demo and live accounts; try either host.
  for (const environment of ['live', 'demo'] as const) {
    const client = await CTraderClient.connectAppOnly({
      environment,
      clientId,
      clientSecret,
      deadlineAt: Date.now() + BUDGET_MS,
    }).catch((e: unknown) => {
      lastError = e;
      return null;
    });
    if (!client) continue;
    try {
      return await client.listAccountsByToken(accessToken);
    } catch (e) {
      lastError = e;
    } finally {
      client.close();
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Could not list cTrader accounts');
}

export default async function handler(req: Request): Promise<Response> {
  try {
    const db = createAdminClient();
    const userId = await authenticate(req, db);
    if (!userId) return json({ error: 'unauthorized', message: 'Please sign in again.' }, 401);
    const environment: BrokerEnvironment = getEnvironment();

    if (req.method === 'GET') {
      const { data, error } = await db
        .from('ct_user_broker_config')
        .select('ctid_trader_account_id')
        .eq('user_id', userId)
        .eq('environment', environment)
        .maybeSingle();
      if (error) throw new Error(error.message);

      const row = data as { ctid_trader_account_id: number } | null;
      const envFallback =
        process.env.CTRADER_OWNER_USER_ID === userId &&
        !!process.env.CTRADER_ACCESS_TOKEN &&
        !!process.env.CTRADER_ACCOUNT_ID;

      const status: BrokerStatus = {
        environment,
        configured: !!row || envFallback,
        source: row ? 'database' : envFallback ? 'env' : 'none',
        accountId: row ? Number(row.ctid_trader_account_id) : envFallback ? Number(process.env.CTRADER_ACCOUNT_ID) : null,
        appCredentialsSet: !!process.env.CTRADER_CLIENT_ID && !!process.env.CTRADER_CLIENT_SECRET,
        encryptionKeySet: !!process.env.TOKEN_ENCRYPTION_KEY,
      };
      return json(status);
    }

    if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

    const body = (await req.json().catch(() => ({}))) as Body;

    if (body.action === 'list-accounts') {
      if (!body.accessToken) return json({ error: 'bad_request', message: 'Access token is required.' }, 400);
      return json({ accounts: await listAccounts(body.accessToken.trim()) });
    }

    if (body.action === 'save') {
      const accessToken = body.accessToken?.trim();
      const accountId = Number(body.accountId);
      if (!accessToken || !Number.isInteger(accountId)) {
        return json({ error: 'bad_request', message: 'Access token and account are required.' }, 400);
      }
      if (!process.env.TOKEN_ENCRYPTION_KEY) {
        return json({ error: 'server_config', message: 'TOKEN_ENCRYPTION_KEY is not set on the server.' }, 500);
      }

      // Never trust the client: confirm the account belongs to this token and matches the server mode.
      const accounts = await listAccounts(accessToken);
      const account = accounts.find((a) => a.accountId === accountId);
      if (!account) return json({ error: 'bad_request', message: 'That account is not available for this token.' }, 400);
      if (account.isLive !== (environment === 'live')) {
        return json(
          {
            error: 'environment_mismatch',
            message: `The server is in ${environment} mode but this is a ${account.isLive ? 'live' : 'demo'} account. Pick a ${environment} account, or change CTRADER_ENVIRONMENT.`,
          },
          400,
        );
      }

      // Prove the credentials work before storing them.
      const client = await CTraderClient.connect({
        environment,
        clientId: requireEnv('CTRADER_CLIENT_ID'),
        clientSecret: requireEnv('CTRADER_CLIENT_SECRET'),
        accessToken,
        accountId,
        deadlineAt: Date.now() + BUDGET_MS,
      });
      client.close();

      const { error } = await db.from('ct_user_broker_config').upsert(
        {
          user_id: userId,
          environment,
          ctid_trader_account_id: accountId,
          access_token_enc: encryptSecret(accessToken),
          refresh_token_enc: body.refreshToken?.trim() ? encryptSecret(body.refreshToken.trim()) : null,
          token_expires_at: null,
        },
        { onConflict: 'user_id,environment' },
      );
      if (error) throw new Error(error.message);
      return json({ ok: true });
    }

    if (body.action === 'disconnect') {
      const { error } = await db
        .from('ct_user_broker_config')
        .delete()
        .eq('user_id', userId)
        .eq('environment', environment);
      if (error) throw new Error(error.message);
      return json({ ok: true });
    }

    return json({ error: 'bad_request', message: 'Unknown action.' }, 400);
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', fn: 'broker', error: errMsg(err) }));
    return json({ error: 'upstream_error', message: errMsg(err) }, 502);
  }
}
