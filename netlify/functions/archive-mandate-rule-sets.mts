import type { SupabaseClient } from '@supabase/supabase-js';
import { authenticate, createAdminClient, errMsg, json } from '../lib/shared';
import { isClearableSpentRuleSet } from '../../lib/pipeline';

// HTTP function: POST /.netlify/functions/archive-mandate-rule-sets
//   body: {}                      -> clear ALL spent FAIL mandate versions
//   body: { ruleSetIds: [uuid] }  -> clear only those (still FAIL-only)
// Isaac (2026-12-17) does not want to see the old FAIL rule sets again.
// Archiving hides them in the UI (archived_at set); the rows and their
// backtest jobs stay in the database as audit history — nothing is
// deleted, edited, or made re-backtestable. Only spent FAIL versions
// with no strategy built on them can be cleared (isClearableSpentRuleSet),
// verified here server-side from the database, never from the browser.

type RuleRow = { id: string; symbol: string; version: number | null; archived_at: string | null };
type JobRow = { status: string; params: { ruleSetId?: string } | null; result: { verdict?: string } | null; created_at: string };

export default async function handler(req: Request): Promise<Response> {
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  try {
    const db: SupabaseClient = createAdminClient();
    const userId = await authenticate(req, db);
    if (!userId) return json({ error: 'unauthorized', message: 'Please sign in again.' }, 401);

    const body = (await req.json().catch(() => ({}))) as { ruleSetIds?: unknown };
    const onlyIds = Array.isArray(body.ruleSetIds)
      ? body.ruleSetIds.filter((x): x is string => typeof x === 'string')
      : null;

    const { data: rules, error: rulesError } = await db
      .from('ct_rule_sets')
      .select('id, symbol, version, archived_at')
      .eq('user_id', userId)
      .eq('kind', 'mandate')
      .in('hypothesis', ['model_ab', 'london_breakout', 'range_mean_reversion', 'trend_pullback'])
      .is('archived_at', null);
    if (rulesError) {
      if (/archived_at|version|schema cache/i.test(rulesError.message)) {
        return json({
          error: 'migration_required',
          message: `Run the Supabase migration 20261217000002_mandate_rule_set_versions.sql, then try again — it adds rule-set versions and clearing spent FAIL versions. (${rulesError.message})`,
        }, 409);
      }
      throw new Error(rulesError.message);
    }

    const { data: jobs, error: jobsError } = await db
      .from('ct_backtest_jobs')
      .select('status, params, result, created_at')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(500);
    if (jobsError) throw new Error(jobsError.message);

    const { data: strategies, error: stratError } = await db
      .from('ct_strategy_configs')
      .select('rule_set_id')
      .eq('user_id', userId)
      .not('rule_set_id', 'is', null);
    if (stratError) throw new Error(stratError.message);
    const strategyRuleSetIds = new Set(
      ((strategies ?? []) as Array<{ rule_set_id: string | null }>).map((s) => s.rule_set_id).filter(Boolean),
    );

    const jobRows = (jobs ?? []) as JobRow[];
    const clearable = ((rules ?? []) as RuleRow[]).filter((r) => {
      if (onlyIds && !onlyIds.includes(r.id)) return false;
      const mine = jobRows.filter((j) => j.params?.ruleSetId === r.id);
      const spent = mine.some((j) => j.status !== 'error');
      const verdict = mine.find((j) => j.status === 'done')?.result?.verdict ?? null;
      return isClearableSpentRuleSet({
        archivedAt: r.archived_at,
        verdict,
        hasSpentBacktest: spent,
        hasStrategy: strategyRuleSetIds.has(r.id),
      });
    });

    if (clearable.length === 0) {
      return json({ archived: 0, message: 'No spent FAIL rule sets to clear. PASS, un-backtested, and strategy-backed versions are never cleared.' });
    }

    const { error: updateError } = await db
      .from('ct_rule_sets')
      .update({ archived_at: new Date().toISOString() })
      .eq('user_id', userId)
      .in('id', clearable.map((r) => r.id))
      .is('archived_at', null);
    if (updateError) {
      if (/archived_at|schema cache|frozen/i.test(updateError.message)) {
        return json({
          error: 'migration_required',
          message: `Run the Supabase migration 20261217000002_mandate_rule_set_versions.sql, then try again — it allows archiving spent FAIL versions. (${updateError.message})`,
        }, 409);
      }
      throw new Error(updateError.message);
    }

    return json({
      archived: clearable.length,
      cleared: clearable.map((r) => `${r.symbol} v${r.version ?? 1}`),
      message: `Cleared ${clearable.length} spent FAIL rule set${clearable.length === 1 ? '' : 's'} (${clearable.map((r) => `${r.symbol} v${r.version ?? 1}`).join(', ')}). They are hidden now; the database keeps them as audit history.`,
    });
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', fn: 'archive-mandate-rule-sets', error: errMsg(err) }));
    return json({ error: 'server_error', message: errMsg(err) }, 500);
  }
}
