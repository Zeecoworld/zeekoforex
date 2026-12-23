import type { SupabaseClient } from '@supabase/supabase-js';
import { authenticate, createAdminClient, errMsg, json } from '../lib/shared';
import { mandateRuleParameters, validateMandateRuleSetInput } from '../../lib/pipeline';
import { SPREAD_LOOKBACK_DAYS, spreadP90From, type SpreadSummaryRow } from '../../lib/spread';

// HTTP function: POST /.netlify/functions/create-mandate-rule-set
//   body: { symbol, strategy, reason }
// Writes frozen rules for ONE of the 3 strategies + one pair, no study
// gate. Spread is the measured p90, never from the browser; pair must be
// READY. Parameters are server-built {mode:'two_strategy', strategy}.
// Versioned per (strategy, pair) by the 20261217000003 trigger; old
// Model A/B versions stay as clearable spent history.

export default async function handler(req: Request): Promise<Response> {
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  try {
    const db: SupabaseClient = createAdminClient();
    const userId = await authenticate(req, db);
    if (!userId) return json({ error: 'unauthorized', message: 'Please sign in again.' }, 401);

    const body = (await req.json().catch(() => ({}))) as { symbol?: unknown; strategy?: unknown; reason?: unknown; params?: unknown; intelligence?: unknown };
    const checked = validateMandateRuleSetInput(body);
    if (!checked.ok) return json({ error: 'bad_request', message: checked.error }, 400);
    const { symbol, strategy, reason } = checked;
    // Optional discovery parameters: validated server-side (ranges, RR >= 2).
    // Absent = defaults (manual rules). Invalid params are rejected, never
    // silently replaced with defaults — a rule set must mean what it says.
    // Optional intelligence upgrade: validated the same way. Absent =
    // plain fixed-SL/TP rules; present = a NEW version that gets its own
    // one-shot backtest (a fixed version's PASS never applies to it).
    let ruleParameters: Record<string, unknown>;
    try {
      ruleParameters = mandateRuleParameters(strategy, body.params, body.intelligence);
    } catch (err) {
      return json({ error: 'bad_request', message: errMsg(err) }, 400);
    }

    // Measured spread for this pair (service role reads the user's samples).
    const { data: summary, error: spreadError } = await db.rpc('ct_spread_summary', {
      p_user: userId,
      p_env: null,
      p_days: SPREAD_LOOKBACK_DAYS,
    });
    if (spreadError) throw new Error(spreadError.message);
    const row = ((summary ?? []) as SpreadSummaryRow[]).find((r) => r.symbol === symbol);
    const spread = spreadP90From(row, 0);
    if (!spread.ok) {
      return json({
        error: 'spread_not_ready',
        message: `Spread for ${symbol} is not READY yet: ${spread.reason}. Let the sampler collect readings, then try again.`,
      }, 409);
    }

    // Insert with a small retry: the DB trigger assigns the next version
    // under an advisory lock, so a 23505 here can only be a lost race
    // against a concurrent create — retrying simply takes the next version.
    let created: { id: string; version: number } | null = null;
    let insertError: { code?: string; message: string } | null = null;
    for (let attempt = 0; attempt < 3 && !created; attempt++) {
      const out = await db
        .from('ct_rule_sets')
        .insert({
          user_id: userId,
          study_id: null,
          kind: 'mandate',
          hypothesis: strategy,
          symbol,
          timeframe: 'M15',
          reason,
          parameters: ruleParameters,
          spread_pips: spread.spreadPips,
        })
        .select('id, version')
        .single();
      if (!out.error && out.data) {
        created = out.data as { id: string; version: number };
      } else {
        insertError = out.error as { code?: string; message: string };
        if (insertError?.code !== '23505') break;
      }
    }
    if (!created) {
      const message = insertError?.message ?? 'Could not write the mandate rules.';
      // Pre-versioning database: the version column / trigger is missing,
      // or the old one-per-pair unique index still refuses a second set.
      if (/version|schema cache|hypothesis|idx_ct_rule_sets/i.test(message) || insertError?.code === '23505') {
        return json({
          error: 'migration_required',
          message: `Run the Supabase migration 20261223000005_trend_pullback.sql (after 20261217000003_two_strategies.sql), then try again — it allows the 3 strategy hypotheses and versions per (strategy, pair). (${message})`,
        }, 409);
      }
      throw new Error(message);
    }
    return json({
      id: created.id,
      version: created.version,
      spreadPips: spread.spreadPips,
      spreadDetail: spread.detail,
    });
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', fn: 'create-mandate-rule-set', error: errMsg(err) }));
    return json({ error: 'server_error', message: errMsg(err) }, 500);
  }
}
