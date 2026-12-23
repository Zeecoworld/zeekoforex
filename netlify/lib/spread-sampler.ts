import type { SupabaseClient } from '@supabase/supabase-js';
import { CTraderClient } from './ctrader';
import { MANDATE_SYMBOLS } from '../../lib/pipeline';
import { median } from '../../lib/spread';
import { requireEnv, resolveCredentials } from './shared';
import type { BrokerEnvironment } from '../../types/trading';

const LISTEN_MS = 4_000; // how long we listen to quotes
const KEEP_DAYS = 90;

export interface SampleOutcome {
  sampled: Array<{ symbol: string; spreadPips: number }>;
  skipped: string[];
}

/**
 * Takes ONE reading per pair for one user: connects, listens to live quotes for a few seconds, and stores the median
 * bid/ask spread seen for each pair, converted to pips with this account's own pip size.
 */
export async function sampleSpreadsForUser(
  db: SupabaseClient,
  userId: string,
  environment: BrokerEnvironment,
  deadlineAt: number,
): Promise<SampleOutcome> {
  const creds = await resolveCredentials(db, userId, environment);
  const client = await CTraderClient.connect({
    environment,
    clientId: requireEnv('CTRADER_CLIENT_ID'),
    clientSecret: requireEnv('CTRADER_CLIENT_SECRET'),
    accessToken: creds.accessToken,
    accountId: creds.accountId,
    deadlineAt,
  });

  try {
    const all = await client.listSymbols();
    const skipped: string[] = [];
    const wanted: Array<{ symbol: string; id: number }> = [];
    for (const symbol of MANDATE_SYMBOLS) {
      const id = all.get(symbol);
      if (id === undefined) skipped.push(`${symbol}: not offered on this account`);
      else wanted.push({ symbol, id });
    }

    const specs = await Promise.all(wanted.map((w) => client.getSymbolSpec(w.id)));
    const pipSizes = new Map(wanted.map((w, i) => [w.id, 10 ** -(specs[i] as { pipPosition: number }).pipPosition]));
    const observed = await client.sampleSpreads(wanted.map((w) => w.id), LISTEN_MS);

    const rows: Array<Record<string, unknown>> = [];
    const sampled: SampleOutcome['sampled'] = [];
    for (const w of wanted) {
      const spreads = observed.get(w.id) ?? [];
      if (spreads.length === 0) {
        skipped.push(`${w.symbol}: no quotes received`);
        continue;
      }
      const spreadPips = Math.round((median(spreads) / (pipSizes.get(w.id) as number)) * 1000) / 1000;
      sampled.push({ symbol: w.symbol, spreadPips });
      rows.push({ user_id: userId, environment, symbol: w.symbol, spread_pips: spreadPips, observations: Math.min(spreads.length, 32000) });
    }

    if (rows.length > 0) {
      const { error } = await db.from('ct_spread_samples').insert(rows);
      if (error) throw new Error(`could not store spread readings: ${error.message} (run the spread_samples migration)`);
    }
    // Housekeeping: keep three months of readings.
    await db
      .from('ct_spread_samples')
      .delete()
      .eq('user_id', userId)
      .lt('sampled_at', new Date(Date.now() - KEEP_DAYS * 86_400_000).toISOString());

    return { sampled, skipped };
  } finally {
    client.close();
  }
}
