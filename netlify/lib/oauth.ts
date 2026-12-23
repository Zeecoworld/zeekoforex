/**
 * cTrader Open API OAuth token refresh (pure-ish: no env reads, no storage, no encryption here).
 *
 * Scope: the scope is chosen when the user authorises the app, NOT at refresh time.
 * Authorise with scope "trading" for full access (account info + trading operations);
 * scope "accounts" is view-only and cannot place/cancel/close orders. A refresh inherits
 * the scope of the original grant, so this module deliberately sends no scope parameter.
 *
 * Rotation: cTrader issues a NEW access token AND a new refresh token on every refresh
 * and invalidates the previous pair. Callers must persist the returned pair (encrypted,
 * e.g. via netlify/lib/crypto.ts) before relying on it; see ensureFreshToken, which
 * saves before returning and surfaces the rotated pair on the error if saving fails.
 *
 * Endpoint form (verified against Spotware docs, help.ctrader.com/open-api/
 * account-authentication, updated 2025-10-21): refresh is POST to
 * https://openapi.ctrader.com/apps/token with grant_type=refresh_token,
 * refresh_token, client_id and client_secret as QUERY parameters (not a form
 * body), Accept/Content-Type application/json. Response keys are camelCase
 * (accessToken/refreshToken/expiresIn/tokenType) plus errorCode/description,
 * which can be non-null even on HTTP 200. Access tokens last ~2,628,000s
 * (~30 days); refresh tokens have no timed expiry but are single-use because
 * of rotation. Query strings can land in proxy logs, so never log the URL.
 */

export const CTRADER_TOKEN_URL = 'https://openapi.ctrader.com/apps/token';

/** The OAuth scope that must have been granted for trading operations. */
export const CTRADER_TRADING_SCOPE = 'trading';

/** Refresh this long before expiry by default. Pass a larger skew for infrequent cron runs. */
export const DEFAULT_REFRESH_SKEW_MS = 5 * 60_000;

export type FetchImpl = typeof fetch;

export interface TokenSet {
  accessToken: string;
  refreshToken: string;
  /** True when the endpoint returned a refresh token different from the one sent. */
  refreshTokenRotated: boolean;
  /** Seconds until the access token expires, as reported by the endpoint (null if omitted). */
  expiresInSeconds: number | null;
  /** Epoch ms when the access token expires (null if the endpoint omitted expires_in). */
  expiresAt: number | null;
  tokenType: string | null;
  scope: string | null;
}

export class OAuthError extends Error {
  constructor(
    message: string,
    public readonly status: number | null = null,
    /**
     * Set only when a refresh succeeded but persisting the rotated pair failed.
     * The caller MUST persist this immediately (the old refresh token is already
     * invalidated) and must never log it.
     */
    public readonly tokenSet: TokenSet | null = null,
  ) {
    super(message);
    this.name = 'OAuthError';
  }
}

const requireNonEmpty = (name: string, value: string): string => {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new OAuthError(`${name} is required to refresh the cTrader access token`);
  }
  return value;
};

const asString = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const asNumber = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
};

/**
 * Exchanges a refresh token for a new access/refresh token pair.
 * Throws OAuthError on transport or endpoint errors; error messages never
 * contain the client secret or either token.
 */
export async function refreshAccessToken(params: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  fetchImpl?: FetchImpl;
  tokenUrl?: string;
  /** Epoch ms used to compute expiresAt (injectable for tests). */
  now?: number;
}): Promise<TokenSet> {
  const clientId = requireNonEmpty('clientId', params.clientId);
  const clientSecret = requireNonEmpty('clientSecret', params.clientSecret);
  const refreshToken = requireNonEmpty('refreshToken', params.refreshToken);
  const fetchImpl = params.fetchImpl ?? fetch;
  const tokenUrl = params.tokenUrl ?? CTRADER_TOKEN_URL;
  const now = params.now ?? Date.now();

  const query = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret,
  });
  const separator = tokenUrl.includes('?') ? '&' : '?';

  let response: Response;
  try {
    response = await fetchImpl(`${tokenUrl}${separator}${query.toString()}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
    });
  } catch (err) {
    throw new OAuthError(`cTrader token refresh request failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  let data: Record<string, unknown> = {};
  try {
    const parsed: unknown = await response.json();
    if (parsed && typeof parsed === 'object') data = parsed as Record<string, unknown>;
  } catch {
    // Non-JSON body: handled by the status / missing-field checks below.
  }

  // Spotware can return HTTP 200 with a non-null errorCode; treat that as failure.
  if (!response.ok || asString(data.errorCode) !== null) {
    const code = asString(data.error) ?? asString(data.errorCode) ?? 'unknown_error';
    const description = asString(data.error_description) ?? asString(data.description);
    throw new OAuthError(
      `cTrader token refresh rejected (HTTP ${response.status}): ${code}${description ? ` - ${description}` : ''}`,
      response.status,
    );
  }

  const accessToken = asString(data.access_token) ?? asString(data.accessToken);
  if (!accessToken) {
    throw new OAuthError('cTrader token refresh response did not include an access token', response.status);
  }
  const returnedRefresh = asString(data.refresh_token) ?? asString(data.refreshToken);
  const expiresInSeconds = asNumber(data.expires_in) ?? asNumber(data.expiresIn);

  return {
    accessToken,
    // If the endpoint ever omits the refresh token, keep the previous one rather
    // than losing the ability to refresh; refreshTokenRotated flags which happened.
    refreshToken: returnedRefresh ?? refreshToken,
    refreshTokenRotated: returnedRefresh !== null && returnedRefresh !== refreshToken,
    expiresInSeconds,
    expiresAt: expiresInSeconds === null ? null : now + expiresInSeconds * 1000,
    tokenType: asString(data.token_type) ?? asString(data.tokenType),
    scope: asString(data.scope),
  };
}

/**
 * True when the access token is expired, expires within `skewMs`, or its expiry
 * is unknown/unparseable (unknown expiry must refresh, never assume valid).
 * `expiresAt`/`now` accept epoch ms, Date, or an ISO string for expiresAt.
 */
export function needsRefresh(
  expiresAt: number | Date | string | null | undefined,
  now: number | Date = Date.now(),
  skewMs: number = DEFAULT_REFRESH_SKEW_MS,
): boolean {
  const expiryMs =
    expiresAt instanceof Date ? expiresAt.getTime() : typeof expiresAt === 'string' ? Date.parse(expiresAt) : expiresAt;
  if (expiryMs === null || expiryMs === undefined || !Number.isFinite(expiryMs)) return true;
  const nowMs = now instanceof Date ? now.getTime() : now;
  const skew = Number.isFinite(skewMs) && skewMs > 0 ? skewMs : 0;
  return expiryMs - nowMs <= skew;
}

export interface StoredToken {
  accessToken: string;
  refreshToken: string;
  expiresAt: number | Date | string | null;
}

/**
 * Storage callbacks supplied by the caller. Encryption is the caller's job:
 * `load` should decrypt (e.g. decryptSecret) and `save` should encrypt
 * (e.g. encryptSecret) before writing to Supabase/env-backed storage.
 */
export interface TokenStore {
  load: () => Promise<StoredToken | null>;
  save: (token: TokenSet) => Promise<void>;
}

export interface EnsureFreshResult {
  accessToken: string;
  expiresAt: number | null;
  /** True when a refresh happened (and the rotated pair was saved) during this call. */
  refreshed: boolean;
}

// Single-flight per store object: concurrent callers sharing one store must not
// both spend the same single-use refresh token.
const inFlight = new WeakMap<TokenStore, Promise<EnsureFreshResult>>();

/**
 * Returns a usable access token, refreshing (and saving the rotated pair) only
 * when the stored token is expired or within the skew window.
 */
export function ensureFreshToken(
  store: TokenStore,
  opts: {
    clientId: string;
    clientSecret: string;
    fetchImpl?: FetchImpl;
    tokenUrl?: string;
    now?: number;
    skewMs?: number;
    forceRefresh?: boolean;
  },
): Promise<EnsureFreshResult> {
  const existing = inFlight.get(store);
  if (existing) return existing;

  const run = (async (): Promise<EnsureFreshResult> => {
    const stored = await store.load();
    if (!stored || !stored.refreshToken) {
      throw new OAuthError('No stored cTrader refresh token; authorise the app with scope "trading" first');
    }
    const now = opts.now ?? Date.now();
    if (!opts.forceRefresh && stored.accessToken && !needsRefresh(stored.expiresAt, now, opts.skewMs)) {
      const expiryMs =
        stored.expiresAt instanceof Date
          ? stored.expiresAt.getTime()
          : typeof stored.expiresAt === 'string'
            ? Date.parse(stored.expiresAt)
            : stored.expiresAt;
      return { accessToken: stored.accessToken, expiresAt: expiryMs ?? null, refreshed: false };
    }

    const tokenSet = await refreshAccessToken({
      clientId: opts.clientId,
      clientSecret: opts.clientSecret,
      refreshToken: stored.refreshToken,
      fetchImpl: opts.fetchImpl,
      tokenUrl: opts.tokenUrl,
      now,
    });
    try {
      // Save BEFORE returning: the old refresh token is already invalidated, so
      // handing out the access token without persisting the pair would strand
      // the next refresh.
      await store.save(tokenSet);
    } catch (err) {
      throw new OAuthError(
        `cTrader token refreshed but saving the rotated pair failed (${err instanceof Error ? err.message : String(err)}); ` +
          'persist error.tokenSet immediately, the previous refresh token is already invalidated',
        null,
        tokenSet,
      );
    }
    return { accessToken: tokenSet.accessToken, expiresAt: tokenSet.expiresAt, refreshed: true };
  })();

  inFlight.set(store, run);
  // Clear the single-flight slot once settled, without masking the result.
  void run.then(
    () => inFlight.delete(store),
    () => inFlight.delete(store),
  );
  return run;
}
