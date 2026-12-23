/** Self-test for cTrader OAuth refresh (mock fetch, no network, no secrets).
 *  Run: npx tsx scripts/oauth-selftest.ts */
import assert from 'node:assert/strict';
import {
  CTRADER_TOKEN_URL,
  ensureFreshToken,
  needsRefresh,
  OAuthError,
  refreshAccessToken,
  type FetchImpl,
  type TokenStore,
  type TokenSet,
} from '../netlify/lib/oauth';

let n = 0;
const ok = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn();
  n++;
  console.log('  ok  ', name);
};

const NOW = 1_700_000_000_000;

interface CapturedCall {
  url: string;
  init: RequestInit | undefined;
}

const mockFetch = (
  handler: (call: CapturedCall) => { status?: number; body: unknown },
): { fetchImpl: FetchImpl; calls: CapturedCall[] } => {
  const calls: CapturedCall[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), init };
    calls.push(call);
    const { status = 200, body } = handler(call);
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    } as Response;
  }) as FetchImpl;
  return { fetchImpl, calls };
};

const main = async (): Promise<void> => {
  await ok('refresh POSTs query params (Spotware documented form) and parses rotated pair', async () => {
    const { fetchImpl, calls } = mockFetch(() => ({
      body: {
        access_token: 'access-new',
        refresh_token: 'refresh-new',
        expires_in: 2_628_000,
        token_type: 'bearer',
        scope: 'trading',
      },
    }));
    const token = await refreshAccessToken({
      clientId: 'client-1',
      clientSecret: 'secret-1',
      refreshToken: 'refresh-old',
      fetchImpl,
      now: NOW,
    });
    assert.equal(calls.length, 1);
    const called = new URL(String(calls[0]?.url));
    assert.equal(`${called.origin}${called.pathname}`, CTRADER_TOKEN_URL);
    assert.equal(calls[0]?.init?.method, 'POST');
    assert.equal(calls[0]?.init?.body, undefined);
    const headers = calls[0]?.init?.headers as Record<string, string>;
    assert.equal(headers['content-type'], 'application/json');
    assert.equal(called.searchParams.get('grant_type'), 'refresh_token');
    assert.equal(called.searchParams.get('refresh_token'), 'refresh-old');
    assert.equal(called.searchParams.get('client_id'), 'client-1');
    assert.equal(called.searchParams.get('client_secret'), 'secret-1');
    assert.equal(called.searchParams.get('scope'), null); // scope is set at authorisation, not refresh
    assert.equal(token.accessToken, 'access-new');
    assert.equal(token.refreshToken, 'refresh-new');
    assert.equal(token.refreshTokenRotated, true);
    assert.equal(token.expiresInSeconds, 2_628_000);
    assert.equal(token.expiresAt, NOW + 2_628_000_000);
    assert.equal(token.scope, 'trading');
  });

  await ok('refresh honours a custom tokenUrl and keeps the old refresh token if none is returned', async () => {
    const { fetchImpl, calls } = mockFetch(() => ({ body: { accessToken: 'access-2', expiresIn: '3600' } }));
    const token = await refreshAccessToken({
      clientId: 'c',
      clientSecret: 's',
      refreshToken: 'refresh-keep',
      fetchImpl,
      tokenUrl: 'https://example.invalid/token',
      now: NOW,
    });
    assert.ok(String(calls[0]?.url).startsWith('https://example.invalid/token?grant_type=refresh_token&'));
    assert.equal(token.accessToken, 'access-2');
    assert.equal(token.refreshToken, 'refresh-keep');
    assert.equal(token.refreshTokenRotated, false);
    assert.equal(token.expiresAt, NOW + 3_600_000);
  });

  await ok('missing expires_in yields null expiry, which needsRefresh treats as stale', async () => {
    const { fetchImpl } = mockFetch(() => ({ body: { access_token: 'a', refresh_token: 'r' } }));
    const token = await refreshAccessToken({ clientId: 'c', clientSecret: 's', refreshToken: 'r0', fetchImpl, now: NOW });
    assert.equal(token.expiresInSeconds, null);
    assert.equal(token.expiresAt, null);
    assert.equal(needsRefresh(token.expiresAt, NOW), true);
  });

  await ok('endpoint errors throw OAuthError without leaking secret or tokens', async () => {
    const { fetchImpl } = mockFetch(() => ({
      status: 400,
      body: { error: 'invalid_grant', error_description: 'refresh token expired' },
    }));
    await assert.rejects(
      refreshAccessToken({ clientId: 'c', clientSecret: 'top-secret', refreshToken: 'refresh-secret', fetchImpl }),
      (err: unknown) => {
        assert.ok(err instanceof OAuthError);
        assert.equal(err.status, 400);
        assert.match(err.message, /invalid_grant/);
        assert.ok(!err.message.includes('top-secret'));
        assert.ok(!err.message.includes('refresh-secret'));
        return true;
      },
    );
  });

  await ok('HTTP 200 with non-null errorCode is a failure, no secret leak', async () => {
    const { fetchImpl } = mockFetch(() => ({
      status: 200,
      body: { accessToken: null, refreshToken: null, errorCode: 'INVALID_GRANT', description: 'bad refresh token' },
    }));
    await assert.rejects(
      refreshAccessToken({ clientId: 'c', clientSecret: 'top-secret', refreshToken: 'refresh-secret', fetchImpl }),
      (err: unknown) => {
        assert.ok(err instanceof OAuthError);
        assert.match(err.message, /INVALID_GRANT/);
        assert.ok(!err.message.includes('top-secret'));
        assert.ok(!err.message.includes('refresh-secret'));
        return true;
      },
    );
  });

  await ok('empty credentials are rejected before any fetch', async () => {
    const { fetchImpl, calls } = mockFetch(() => ({ body: {} }));
    await assert.rejects(
      refreshAccessToken({ clientId: '', clientSecret: 's', refreshToken: 'r', fetchImpl }),
      OAuthError,
    );
    assert.equal(calls.length, 0);
  });

  await ok('needsRefresh: expiry, skew window, unknown expiry, Date/ISO inputs', () => {
    assert.equal(needsRefresh(NOW + 3_600_000, NOW, 300_000), false);
    assert.equal(needsRefresh(NOW + 299_999, NOW, 300_000), true); // inside skew
    assert.equal(needsRefresh(NOW + 300_000, NOW, 300_000), true); // boundary counts as stale
    assert.equal(needsRefresh(NOW - 1, NOW, 0), true); // already expired
    assert.equal(needsRefresh(null, NOW), true);
    assert.equal(needsRefresh(undefined, NOW), true);
    assert.equal(needsRefresh('not-a-date', NOW), true);
    assert.equal(needsRefresh(new Date(NOW + 3_600_000), new Date(NOW), 300_000), false);
    assert.equal(needsRefresh(new Date(NOW + 3_600_000).toISOString(), NOW, 300_000), false);
  });

  await ok('ensureFreshToken returns the stored token without fetching when still fresh', async () => {
    const { fetchImpl, calls } = mockFetch(() => ({ body: {} }));
    let saves = 0;
    const store: TokenStore = {
      load: async () => ({ accessToken: 'access-stored', refreshToken: 'refresh-stored', expiresAt: NOW + 3_600_000 }),
      save: async () => {
        saves++;
      },
    };
    const result = await ensureFreshToken(store, { clientId: 'c', clientSecret: 's', fetchImpl, now: NOW });
    assert.deepEqual(result, { accessToken: 'access-stored', expiresAt: NOW + 3_600_000, refreshed: false });
    assert.equal(calls.length, 0);
    assert.equal(saves, 0);
  });

  await ok('ensureFreshToken refreshes when stale and saves the rotated pair before returning', async () => {
    const { fetchImpl, calls } = mockFetch(() => ({
      body: { access_token: 'access-fresh', refresh_token: 'refresh-fresh', expires_in: 7200 },
    }));
    const saved: TokenSet[] = [];
    const store: TokenStore = {
      load: async () => ({ accessToken: 'access-stale', refreshToken: 'refresh-stale', expiresAt: NOW - 1000 }),
      save: async (token) => {
        saved.push(token);
      },
    };
    const result = await ensureFreshToken(store, { clientId: 'c', clientSecret: 's', fetchImpl, now: NOW });
    assert.equal(result.accessToken, 'access-fresh');
    assert.equal(result.refreshed, true);
    assert.equal(result.expiresAt, NOW + 7_200_000);
    assert.equal(calls.length, 1);
    assert.equal(saved.length, 1);
    assert.equal(saved[0]?.refreshToken, 'refresh-fresh');
    assert.equal(saved[0]?.refreshTokenRotated, true);
  });

  await ok('ensureFreshToken single-flights concurrent callers sharing one store', async () => {
    const { fetchImpl, calls } = mockFetch(() => ({
      body: { access_token: 'access-once', refresh_token: 'refresh-once', expires_in: 7200 },
    }));
    const store: TokenStore = {
      load: async () => ({ accessToken: 'access-stale', refreshToken: 'refresh-stale', expiresAt: null }),
      save: async () => undefined,
    };
    const [a, b] = await Promise.all([
      ensureFreshToken(store, { clientId: 'c', clientSecret: 's', fetchImpl, now: NOW }),
      ensureFreshToken(store, { clientId: 'c', clientSecret: 's', fetchImpl, now: NOW }),
    ]);
    assert.equal(a.accessToken, 'access-once');
    assert.equal(b.accessToken, 'access-once');
    assert.equal(calls.length, 1); // the single-use refresh token is spent once
  });

  await ok('ensureFreshToken surfaces the rotated pair on the error if saving fails', async () => {
    const { fetchImpl } = mockFetch(() => ({
      body: { access_token: 'access-rotated', refresh_token: 'refresh-rotated', expires_in: 7200 },
    }));
    const store: TokenStore = {
      load: async () => ({ accessToken: 'access-stale', refreshToken: 'refresh-stale', expiresAt: NOW - 1000 }),
      save: async () => {
        throw new Error('db down');
      },
    };
    await assert.rejects(
      ensureFreshToken(store, { clientId: 'c', clientSecret: 's', fetchImpl, now: NOW }),
      (err: unknown) => {
        assert.ok(err instanceof OAuthError);
        assert.equal(err.tokenSet?.refreshToken, 'refresh-rotated');
        assert.ok(!err.message.includes('refresh-rotated'));
        return true;
      },
    );
  });

  await ok('ensureFreshToken throws when nothing is stored', async () => {
    const store: TokenStore = { load: async () => null, save: async () => undefined };
    await assert.rejects(ensureFreshToken(store, { clientId: 'c', clientSecret: 's', now: NOW }), OAuthError);
  });

  console.log(`\noauth-selftest: ${n} checks passed`);
};

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
