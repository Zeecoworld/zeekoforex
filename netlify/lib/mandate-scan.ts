/**
 * Mandate scan wiring: one of the 3 strategies + fundamentals + hard USD risk caps.
 * Called from execute-strategy for strategies with parameters.mode === 'two_strategy'.
 * Demo forward-testing is allowed; live still requires the pipeline demo gate
 * (enforced by caller) plus ALLOW_LIVE_TRADING. Calendar unavailable => WAIT.
 * Safety-first guardrails (mandate.ts) are enforced here on every scan:
 * spread vs measured p90, daily loss-streak pause, USD-direction cap, and
 * intraday drawdown pause — all through validateOrderIntent.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { BAR_PERIOD, type CTraderClient, type OpenPosition, type SymbolSpec } from './ctrader';
import type { Bar } from './bars';
import { evaluateStrategy, strategyFromParameters, strategyParamsFromParameters, summarizeStrategyDiagnostics, emptyStrategyDiagnostics, lagosTimeOnDayOf, type StrategyBars } from './two-strategies';
import { manageOpenPosition, type IntelligenceOptions } from './intelligence';
import { intelligenceFromParameters } from '../../lib/pipeline';
import {
  ALLOWED_SYMBOLS, isAllowedSymbol, isTradingWindow, validateOrderIntent,
  sizeForUsdRisk, pendingCancelDecision, MAX_RISK_PER_TRADE_USD, streakAwareRiskUsd,
} from './mandate';
import { HttpCalendarSource, fundamentalGate, type CalendarEvent } from './fundamentals';
import { quoteToAccountRate } from '../../lib/sizing';
import { SPREAD_LOOKBACK_DAYS, spreadP90From, type SpreadSummaryRow } from '../../lib/spread';
import type { BrokerEnvironment, StrategyConfig, Timeframe } from '../../types/trading';

export interface MandateScanContext {
  db: SupabaseClient;
  client: CTraderClient;
  symbols: Map<string, number>;
  environment: BrokerEnvironment;
  now: Date;
  balance: number;
  currency: string | null;
  /**
   * Current spread per symbol (median bid/ask spread seen in the live-quote
   * sample taken once per cycle, in PRICE units). Missing for a pair means
   * the spread guard cannot verify it, and the scan refuses to trade that
   * pair rather than trading blind.
   */
  currentSpreads?: Map<string, number>;
}

const TF_MS: Record<string, number> = { M15: 900_000, H1: 3_600_000, H4: 14_400_000, D1: 86_400_000 };

async function loadCalendar(nowMs: number): Promise<CalendarEvent[] | null> {
  const url = process.env.CALENDAR_JSON_URL;
  if (!url) return null; // mandate: no calendar => no new trades, never claim news checked
  const src = new HttpCalendarSource(fetch, url);
  const events = await src.fetchEvents({ fromMs: nowMs - 86_400_000, toMs: nowMs + 2 * 86_400_000 });
  // Zero parseable events over a 3-day window means the feed shape changed or
  // it is empty/stale, not "no news": fail closed to WAIT.
  return events.length > 0 ? events : null;
}

async function closedBars(ctx: MandateScanContext, symbolId: number, tf: Timeframe, count: number) {
  const periodMs = TF_MS[tf] as number;
  const nowMs = ctx.now.getTime();
  const fetched = await ctx.client.getTrendbars(symbolId, BAR_PERIOD[tf], nowMs - periodMs * count * 2, nowMs);
  return fetched.filter((b) => b.time + periodMs <= nowMs).slice(-count);
}

/** Cancel stale pendings / close on loss-cap or Friday close. Returns actions taken. */
export async function mandateHousekeeping(ctx: MandateScanContext, equity: number): Promise<string[]> {
  const actions: string[] = [];
  const window = isTradingWindow(ctx.now);
  const pendings = await ctx.client.getPendingOrders().catch(() => []);
  for (const p of pendings) {
    const decision = pendingCancelDecision(
      { expiresAtMs: p.expirationTimestamp ?? null },
      { now: ctx.now, lossCap: equity <= 9990 },
    );
    if (decision.cancel && p.orderId) {
      await ctx.client.cancelOrder(p.orderId).catch(() => undefined);
      actions.push(`cancelled pending ${p.orderId}: ${decision.reasons.join('; ')}`);
    }
  }
  // Flat by 21:00 Lagos EVERY day (both strategies are intraday), plus
  // weekends and the loss-cap floor. Housekeeping runs before the scan
  // window check in execute-strategy, so a 21:00+ cycle still closes.
  const afterClose = ctx.now.getTime() >= lagosTimeOnDayOf(ctx.now.getTime(), 21, 0);
  const weekend = !window.allowed && /weekend|saturday|sunday/i.test(window.reason ?? '');
  if (equity <= 9990 || afterClose || weekend) {
    for (const pos of await ctx.client.getOpenPositions().catch(() => [])) {
      await ctx.client.closePosition(pos.positionId, pos.volumeUnits).catch(() => undefined);
      actions.push(`closed position ${pos.positionId} (${equity <= 9990 ? 'loss cap floor' : 'flat by 21:00 Lagos / no overnight holding'})`);
    }
  }
  return actions;
}

/**
 * Intelligence upgrade — live position management. For each open position
 * this strategy owns (broker label `mandate-<strategy>`), decide with
 * manageOpenPosition (breakeven / trailing / early close) and act on it:
 * amend the stop via cTrader, or close the position. Best favourable since
 * entry is read off closed M15 bars, so a restart mid-trade still trails
 * correctly. One position failing never blocks the others or the entry
 * scan — the failure is reported in the run status.
 */
async function manageIntelligencePositions(
  ctx: MandateScanContext,
  strategy: StrategyConfig,
  strategyId: string,
  symbol: string,
  symbolId: number,
  bars: StrategyBars,
  events: CalendarEvent[],
  nowMs: number,
): Promise<string[]> {
  const actions: string[] = [];
  const intelligence = intelligenceFromParameters(strategy.parameters);
  if (!intelligence?.enabled) return actions;
  let positions: OpenPosition[];
  try {
    positions = await ctx.client.getOpenPositions();
  } catch {
    return ['management skipped: could not read open positions'];
  }
  let spec: SymbolSpec | null = null;
  try {
    spec = await ctx.client.getSymbolSpec(symbolId);
  } catch {
    spec = null;
  }
  if (!spec) return ['management skipped: could not read symbol spec'];
  const pipSize = 10 ** -spec.pipPosition;
  const recentM15 = await closedBars(ctx, symbolId, 'M15', 400).catch(() => [] as Bar[]);
  for (const pos of positions) {
    if (pos.symbolId !== symbolId) continue;
    if ((pos.label ?? '') !== `mandate-${strategyId}`) continue; // only this strategy's positions, never anything else on the account
    if (pos.side !== 'BUY' && pos.side !== 'SELL') continue;
    if (pos.entryPrice === null || pos.stopLoss === null || pos.takeProfit === null) continue;
    const riskPips = Math.abs(pos.entryPrice - pos.stopLoss) / pipSize;
    if (!(riskPips > 0)) continue;
    const sinceEntry = recentM15.filter((b) => pos.openedAt === null || b.time >= pos.openedAt);
    const bestFavourable =
      pos.side === 'BUY'
        ? Math.max(pos.entryPrice, ...sinceEntry.map((b) => b.high))
        : Math.min(pos.entryPrice, ...sinceEntry.map((b) => b.low));
    try {
      const action = manageOpenPosition({
        position: {
          side: pos.side, entry: pos.entryPrice, stopLoss: pos.stopLoss, takeProfit: pos.takeProfit,
          riskPips, pipSize, bestFavourable,
        },
        symbol,
        now: nowMs,
        h1: bars.h1,
        h4: bars.h4,
        d1: bars.d1,
        events,
        eventsKnown: true,
        options: intelligence,
      });
      if (action.type === 'close') {
        await ctx.client.closePosition(pos.positionId, pos.volumeUnits);
        actions.push(`closed ${pos.positionId} (${action.reason}: ${action.detail})`);
      } else if (action.type === 'moveStop') {
        // Both stops are always sent: an omitted take-profit may be cleared by the broker.
        await ctx.client.amendPositionStops(pos.positionId, action.stopLoss, pos.takeProfit);
        actions.push(`stop ${pos.positionId} -> ${action.stopLoss.toFixed(5)} (${action.reason})`);
      }
    } catch (err) {
      actions.push(`management failed for ${pos.positionId}: ${String(err).slice(0, 120)}`);
    }
  }
  return actions;
}

export async function runMandateStrategy(ctx: MandateScanContext, strategy: StrategyConfig): Promise<string> {
  const nowMs = ctx.now.getTime();
  const symbol = strategy.symbol.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (!isAllowedSymbol(symbol)) return `mandate_wait: ${symbol} not in 7 majors (${ALLOWED_SYMBOLS.join(',')})`;
  const window = isTradingWindow(ctx.now);
  if (!window.allowed) return `mandate_wait: outside Lagos window (${window.reason ?? ''})`;

  const events = await loadCalendar(nowMs).catch(() => null);
  if (!events) return 'mandate_wait: economic calendar unavailable (CALENDAR_JSON_URL unset/failed); news not checked, no trade';

  const gate = fundamentalGate(symbol, events, nowMs);
  if (!gate.allowed) return `mandate_wait: fundamental blackout ${gate.reasons.join('; ')}`;

  const symbolId = ctx.symbols.get(symbol);
  if (symbolId === undefined) return `mandate_wait: symbol ${symbol} not found`;
  const spec: SymbolSpec = await ctx.client.getSymbolSpec(symbolId);
  const pipSize = 10 ** -spec.pipPosition;

  const strategyId = strategyFromParameters(strategy.parameters);
  if (!strategyId) return 'mandate_wait: not a three-strategy rule set (Model A/B retired); no trade';
  // Intelligence upgrade (stored on the rule set, disabled by default):
  // the entry gate and the position management below only run when it is
  // enabled. A fixed-SL/TP rule set never reaches this code.
  const intelligence: IntelligenceOptions | null = intelligenceFromParameters(strategy.parameters);
  // Trend pullback needs H4/D1 always (EMA trend on both); the other two
  // only need them when the intelligence upgrade is enabled.
  const needHtf = intelligence?.enabled || strategyId === 'trend_pullback';
  const bars: StrategyBars = {
    h1: await closedBars(ctx, symbolId, 'H1', 300),
    m15: await closedBars(ctx, symbolId, 'M15', 400),
    ...(needHtf
      ? {
          h4: await closedBars(ctx, symbolId, 'H4', 100),
          d1: await closedBars(ctx, symbolId, 'D1', 60),
        }
      : {}),
  };

  // Manage this strategy's open positions FIRST (before any new entry):
  // breakeven / trailing / early close on HTF flip or imminent news.
  // Runs on every scan while a position is open, even when no new setup
  // fires. Each action is reported in the run status.
  const managed: string[] = [];
  if (intelligence?.enabled) {
    managed.push(...(await manageIntelligencePositions(ctx, strategy, strategyId, symbol, symbolId, bars, events, nowMs)));
  }
  const managedNote = managed.length ? ` [managed: ${managed.join('; ')}]` : '';

  const diagnostics = emptyStrategyDiagnostics();
  const evaluation = evaluateStrategy(strategyId, symbol, bars, pipSize, nowMs, {
    events, enforceBlackout: true, diagnostics,
    // A rule set's stored params (discovery or manual) trade exactly as backtested; absent = defaults.
    params: strategyParamsFromParameters(strategy.parameters),
    intelligence: intelligence ?? undefined,
  });
  const signal = evaluation.signal;
  if (!signal) return `mandate_wait: ${evaluation.reasons.slice(0, 4).join('; ') || 'no setup'} [gates ${summarizeStrategyDiagnostics(diagnostics)}]${managedNote}`;

  // Equity + existing exposure from broker (never trust DB alone).
  const positions = await ctx.client.getOpenPositions();
  const pendings = await ctx.client.getPendingOrders().catch(() => []);
  const pnl = await ctx.client.getUnrealizedPnl().catch(() => new Map<string, number>());
  const equity = ctx.balance + [...pnl.values()].reduce((a, b) => a + b, 0);
  const symbolById = new Map([...ctx.symbols.entries()].map(([n, id]) => [id, n]));
  const dayStart = new Date(Date.UTC(ctx.now.getUTCFullYear(), ctx.now.getUTCMonth(), ctx.now.getUTCDate())).toISOString();
  const { data: closedToday } = await ctx.db.from('ct_trades').select('pnl, closed_at')
    .eq('user_id', strategy.user_id).eq('environment', ctx.environment).eq('status', 'closed').gte('closed_at', dayStart)
    .order('closed_at', { ascending: false });
  const dailyPnl = ((closedToday ?? []) as Array<{ pnl: number | null }>).reduce((s, t) => s + (t.pnl ?? 0), 0);
  // One trade per pair per Lagos day (all strategies): any non-error
  // trade this strategy opened today blocks a second entry.
  const lagosMidnight = new Date(lagosTimeOnDayOf(nowMs, 0, 0)).toISOString();
  const { data: openedToday } = await ctx.db.from('ct_trades').select('id, status')
    .eq('user_id', strategy.user_id).eq('strategy_id', strategy.id).eq('environment', ctx.environment)
    .gte('opened_at', lagosMidnight).neq('status', 'error').limit(1);
  if ((openedToday ?? []).length > 0) return `mandate_wait: ${strategyId} already traded ${symbol} today (one trade per pair per day)`;

  // Guardrail inputs (mandate.ts): daily loss streak, spread vs measured p90,
  // and the intraday drawdown baseline. Day-start equity is approximated as
  // the current balance minus today's realised P/L: exact when no position is
  // open at 00:00 Lagos (the usual case — pendings never carry overnight and
  // open positions typically close intraday), and off by a carried position's
  // day-start floating when one is held overnight. The USD 9,990 floor still
  // bounds total loss in that edge case.
  let consecutiveLossesToday = 0;
  for (const t of (closedToday ?? []) as Array<{ pnl: number | null }>) {
    if (t.pnl !== null && t.pnl < 0) consecutiveLossesToday++;
    else break; // first non-loss (or unknown P/L) ends the streak
  }
  const dayStartEquityUsd = ctx.balance - dailyPnl;
  const { data: spreadSummary } = await ctx.db.rpc('ct_spread_summary', {
    p_user: strategy.user_id,
    p_env: ctx.environment,
    p_days: SPREAD_LOOKBACK_DAYS,
  });
  const spreadRow = ((spreadSummary ?? []) as SpreadSummaryRow[]).find((r) => r.symbol === symbol);
  const spreadThreshold = spreadP90From(spreadRow, 0);
  if (!spreadThreshold.ok) {
    return `mandate_wait: spread p90 threshold for ${symbol} unavailable (${spreadThreshold.reason}); no trade without a verified spread threshold`;
  }
  const currentSpreadPrice = ctx.currentSpreads?.get(symbol);
  const currentSpreadPips =
    currentSpreadPrice === undefined ? null : currentSpreadPrice / pipSize;

  // Size at the USD 2 mandate max, streak-aware: USD 1 after a losing trade
  // today (mandate.ts streakAwareRiskUsd), so a 2-loss day costs at most
  // USD 2 + USD 1 = USD 3 before the daily loss-streak pause. Live pip
  // value conversion as before.
  const tradeRiskUsd = streakAwareRiskUsd(consecutiveLossesToday);
  if (!ctx.currency) return 'mandate_wait: account currency unknown, cannot size USD risk';
  const lastPrice = async (id: number) => {
    const b = await ctx.client.getTrendbars(id, BAR_PERIOD.H1, nowMs - 5 * 86_400_000, nowMs);
    return b.length ? (b[b.length - 1]?.close ?? null) : null;
  };
  const conversion = await quoteToAccountRate(symbol.slice(3), ctx.currency, ctx.symbols, lastPrice);
  if (!conversion) return 'mandate_wait: pip-value conversion unavailable';
  const pipValuePerUnit = pipSize * conversion.rate;
  const sized = sizeForUsdRisk({
    riskUsd: tradeRiskUsd, stopPips: signal.riskPips, pipValuePerUnit,
    minUnits: spec.minVolume / 100, stepUnits: spec.stepVolume / 100, maxUnits: spec.maxVolume / 100,
  });
  if (!sized.ok) return `mandate_wait: sizing refused (${sized.reason})`;

  const validation = validateOrderIntent({
    symbol, side: signal.side, entry: signal.entry, sl: signal.stopLoss, tp: signal.takeProfit,
    plannedRiskUsd: sized.riskUsd, equity, dailyRealizedPnl: dailyPnl, now: ctx.now,
    kind: 'market',
    // Guardrails: spread vs measured p90, daily loss-streak pause, intraday
    // drawdown pause, and the USD-direction cap (sides supplied, so the
    // correlation guard can count the book).
    consecutiveLossesToday,
    currentSpreadPips,
    spreadP90ThresholdPips: spreadThreshold.spreadPips,
    dayStartEquityUsd,
    openPositions: positions.map((p) => ({
      symbol: symbolById.get(p.symbolId ?? -1) ?? '',
      riskUsd: MAX_RISK_PER_TRADE_USD,
      side: p.side ?? undefined,
    })),
    pendingOrders: pendings.map((p) => ({
      symbol: symbolById.get(p.symbolId ?? -1) ?? '',
      riskUsd: MAX_RISK_PER_TRADE_USD,
      side: p.side ?? undefined,
    })),
  });
  if (!validation.ok) return `mandate_wait: ${validation.reasons.join('; ')}`;

  const clientOrderId = `ts-${strategy.id.slice(0, 8)}-${symbol}-${Math.floor(nowMs / 900_000)}`.slice(0, 50);
  const { data: inserted, error } = await ctx.db.from('ct_trades').insert({
    user_id: strategy.user_id, strategy_id: strategy.id, symbol, side: signal.side,
    volume_units: sized.units, stop_loss_pips: signal.riskPips, take_profit_pips: signal.rewardPips,
    status: 'pending', environment: ctx.environment,
  }).select('id').single();
  if (error || !inserted) return `mandate_error: audit insert failed ${error?.message ?? ''}`;
  const tradeId = (inserted as { id: string }).id;

  try {
    const result = await ctx.client.placeMarketOrder({
      symbol: spec, side: signal.side, volumeUnits: sized.units,
      stopLossPips: signal.riskPips, takeProfitPips: signal.rewardPips,
      label: `mandate-${signal.strategy}`, comment: `${signal.strategy} ${signal.reason} bias ${gate.biasScore.toFixed(2)}`,
      clientOrderId,
    });
    await ctx.db.from('ct_trades').update({
      status: 'open',
      broker_order_id: result.orderId, broker_position_id: result.positionId,
      entry_price: result.fillPrice ?? signal.entry, opened_at: ctx.now.toISOString(),
      raw_response: result.raw as Record<string, unknown>,
    }).eq('id', tradeId);
    return `mandate_order: ${signal.strategy} ${signal.side} ${symbol} @ ${signal.entry} SL ${signal.stopLoss} TP ${signal.takeProfit} risk USD ${sized.riskUsd.toFixed(2)} RR ${signal.rr.toFixed(2)}${managedNote}`;
  } catch (err) {
    await ctx.db.from('ct_trades').update({ status: 'error', error_message: String(err).slice(0, 1000) }).eq('id', tradeId);
    return `mandate_error: ${String(err)} (no resubmit; reconcile intent ${clientOrderId})`;
  }
}
