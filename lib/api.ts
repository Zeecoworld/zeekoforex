import { getSupabaseBrowserClient } from '@/lib/supabase/browser';

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Calls a Netlify function with the signed-in user's Supabase JWT. */
export async function apiFetch<T>(fn: 'account' | 'broker' | 'backtest-background' | 'discovery-background' | 'create-mandate-rule-set' | 'archive-mandate-rule-sets' | 'spread-now' | 'notify-test' | 'position-size' | 'daily-summary', init?: { method?: 'GET' | 'POST'; body?: unknown }): Promise<T> {
  const { data } = await getSupabaseBrowserClient().auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new ApiError('Please sign in again.', 401, 'unauthorized');

  const res = await fetch(`/.netlify/functions/${fn}`, {
    method: init?.method ?? 'GET',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
  });

  const payload = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
  if (!res.ok) {
    const fallback =
      res.status === 404
        ? 'Backend functions not found. Deploy to Netlify (or run `netlify dev`) to use live account data.'
        : `Request failed (${res.status})`;
    throw new ApiError(payload.message ?? fallback, res.status, payload.error);
  }
  return payload as T;
}
