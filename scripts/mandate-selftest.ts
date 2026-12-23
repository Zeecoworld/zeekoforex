/**
 * Self-test for the mandate risk layer + fundamentals gate (no broker, no network).
 * Run: npx tsx scripts/mandate-selftest.ts
 */
import assert from 'node:assert/strict';
import {
  ALLOWED_SYMBOLS,
  BASELINE_EQUITY_USD,
  DAILY_PROFIT_LOCK_USD,
  EQUITY_FLOOR_USD,
  MAX_CONSECUTIVE_LOSSES_PER_DAY,
  MAX_INTRADAY_DRAWDOWN_USD,
  MAX_RISK_PER_TRADE_USD,
  MAX_TOTAL_RISK_USD,
  computePendingExpiry,
  intradayDrawdownCheck,
  isTradingWindow,
  lagosParts,
  lossStreakCheck,
  pendingCancelDecision,
  sizeForUsdRisk,
  spreadGuardCheck,
  streakAwareRiskUsd,
  usdDirectionCounts,
  usdDirectionFor,
  validateOrderIntent,
  type OrderIntent,
} from '../netlify/lib/mandate';
import {
  FixtureCalendarSource,
  HttpCalendarSource,
  blackoutFor,
  buildFixtureEvents,
  currencyBias,
  fundamentalGate,
  makeFixtureEvent,
  nextBlackoutStart,
  normalizeCalendarEvents,
  pairBias,
  type CalendarEvent,
} from '../netlify/lib/fundamentals';

let n = 0;
const ok = (name: string, fn: () => void): void => {
  fn();
  n++;
  console.log('  ok  ', name);
};
const okAsync = async (name: string, fn: () => Promise<void>): Promise<void> => {
  await fn();
  n++;
  console.log('  ok  ', name);
};

// Lagos is UTC+1: 10:00 Lagos = 09:00 UTC. Dec 2026: 16th Wed, 18th Fri, 19th Sat.
const at = (day: number, hourLagos: number, minute = 0): number =>
  Date.UTC(2026, 11, day, hourLagos - 1, minute);
const WED_10 = at(16, 10);

async function main(): Promise<void> {
  // ---- constants / allowlist
  ok('mandate constants: USD 2 / USD 10 / 10000 / 9990 / USD 50 lock, 7 majors (Option 1, 2026-12-17)', () => {
    assert.equal(MAX_RISK_PER_TRADE_USD, 2);
    assert.equal(MAX_TOTAL_RISK_USD, 10);
    assert.equal(BASELINE_EQUITY_USD, 10_000);
    assert.equal(EQUITY_FLOOR_USD, 9_990);
    assert.equal(DAILY_PROFIT_LOCK_USD, 50);
    assert.deepEqual([...ALLOWED_SYMBOLS], ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF', 'NZDUSD']);
  });
  ok('streak-aware risk: USD 2 fresh, USD 1 after a loss today (halved, never below USD 1)', () => {
    assert.equal(streakAwareRiskUsd(0), 2);
    assert.equal(streakAwareRiskUsd(0, 2), 2);
    assert.equal(streakAwareRiskUsd(1), 1);
    assert.equal(streakAwareRiskUsd(2), 1);
    assert.equal(streakAwareRiskUsd(-1), 2); // invalid count: fail safe to base risk
    assert.equal(streakAwareRiskUsd(1, 5), 2.5); // halves from whatever base is passed
  });

  // ---- Lagos clock + window
  ok('lagosParts converts UTC to Lagos wall time', () => {
    const p = lagosParts(Date.UTC(2026, 11, 16, 8, 30)); // 09:30 Lagos, Wednesday
    assert.equal(p.weekday, 3);
    assert.equal(p.hour, 9);
    assert.equal(p.minute, 30);
    assert.equal(p.dateKey, '2026-12-16');
  });
  ok('window: Wed 09:00-21:00 Lagos allowed, boundaries enforced', () => {
    assert.equal(isTradingWindow(at(16, 8, 59)).allowed, false);
    assert.equal(isTradingWindow(at(16, 9)).allowed, true);
    assert.equal(isTradingWindow(at(16, 20, 59)).allowed, true);
    assert.equal(isTradingWindow(at(16, 21)).allowed, false);
    assert.equal(isTradingWindow(WED_10).closeBy, at(16, 21));
  });
  ok('window: no new entries 24/25/31 Dec or 1 Jan, next open skips them', () => {
    // Dec 2026: 23rd Wed (normal), 24th Thu, 25th Fri, 28th Mon, 31st Thu; 1 Jan 2027 Fri, 4 Jan Mon.
    assert.equal(isTradingWindow(at(23, 10)).allowed, true);
    assert.equal(isTradingWindow(at(24, 10)).allowed, false); // Christmas Eve, thin
    assert.equal(isTradingWindow(at(25, 10)).allowed, false); // Christmas Day, closed
    assert.match(isTradingWindow(at(25, 10)).reason, /Christmas Day/);
    assert.equal(isTradingWindow(at(24, 10)).nextOpenMs, at(28, 9)); // Mon 28 Dec 09:00 Lagos
    assert.equal(isTradingWindow(at(31, 10)).allowed, false); // New Year's Eve, thin
    const jan1 = Date.UTC(2027, 0, 1, 9); // 10:00 Lagos
    assert.equal(isTradingWindow(jan1).allowed, false);
    assert.equal(isTradingWindow(jan1).nextOpenMs, Date.UTC(2027, 0, 4, 8)); // Mon 4 Jan 09:00 Lagos
    assert.equal(computePendingExpiry(at(24, 10)), null);
    assert.equal(computePendingExpiry(at(25, 10)), null);
  });
  ok('window: Friday no new entries at/after 20:00, close before 21:00; weekend closed', () => {
    assert.equal(isTradingWindow(at(18, 19, 59)).allowed, true);
    assert.equal(isTradingWindow(at(18, 20)).allowed, false);
    assert.equal(isTradingWindow(at(18, 20, 30)).closeBy, at(18, 21));
    assert.equal(isTradingWindow(at(19, 10)).allowed, false); // Saturday
    assert.equal(isTradingWindow(at(20, 10)).allowed, false); // Sunday
  });

  // ---- pending expiry
  ok('pending expiry: 5 min before 21:00 Lagos on a weekday', () => {
    assert.equal(computePendingExpiry(WED_10), at(16, 20, 55));
  });
  ok('pending expiry: blackout start wins when earlier', () => {
    assert.equal(computePendingExpiry(WED_10, at(16, 14)), at(16, 13, 55));
    assert.equal(computePendingExpiry(WED_10, at(17, 14)), at(16, 20, 55)); // tomorrow: today 21:00 still earliest
  });
  ok('pending expiry: Friday capped 5 min before 20:00', () => {
    assert.equal(computePendingExpiry(at(18, 10)), at(18, 19, 55));
  });
  ok('pending expiry: null when no compliant future expiry exists', () => {
    assert.equal(computePendingExpiry(at(16, 20, 57)), null); // past 20:55
    assert.equal(computePendingExpiry(WED_10, WED_10 + 3 * 60_000), null); // blackout in 3 min
    assert.equal(computePendingExpiry(at(19, 10)), null); // Saturday
  });

  // ---- order-intent validation
  const baseIntent = (over: Partial<OrderIntent> = {}): OrderIntent => ({
    symbol: 'EURUSD',
    side: 'buy',
    entry: 1.1,
    sl: 1.095,
    tp: 1.11, // RR 2
    plannedRiskUsd: 2,
    openPositions: [],
    pendingOrders: [],
    equity: 10_000,
    dailyRealizedPnl: 0,
    now: WED_10,
    ...over,
  });

  ok('validate: clean intent passes with RR and worst-case reported', () => {
    const v = validateOrderIntent(baseIntent());
    assert.equal(v.ok, true, v.reasons.join('; '));
    assert.ok(Math.abs((v.riskReward ?? 0) - 2) < 1e-9);
    assert.equal(v.worstCaseEquityUsd, 9_998);
    assert.equal(v.actions.blockNewTrade, false);
  });
  ok('validate: sell with RR 2 passes; RR below 2 and wrong-side SL/TP blocked', () => {
    assert.equal(validateOrderIntent(baseIntent({ side: 'sell', sl: 1.105, tp: 1.09 })).ok, true);
    const lowRr = validateOrderIntent(baseIntent({ tp: 1.1075 })); // RR 1.5
    assert.equal(lowRr.ok, false);
    assert.ok(lowRr.codes.includes('rr_below_minimum'));
    assert.ok(validateOrderIntent(baseIntent({ sl: 1.105 })).codes.includes('sl_tp_wrong_side'));
  });
  ok('validate: non-major symbol, per-trade cap and total cap blocked', () => {
    assert.ok(validateOrderIntent(baseIntent({ symbol: 'XAUUSD' })).codes.includes('symbol_not_allowed'));
    assert.ok(validateOrderIntent(baseIntent({ plannedRiskUsd: 2.01 })).codes.includes('planned_risk_above_cap'));
    // Total cap: existing book at USD 9 + new USD 2 = USD 11 > USD 10.
    // (With the 3-slot cap x USD 2 a fresh book can reach at most USD 6, so
    // the total cap now bites only on a legacy/oversized book — it stays as
    // the backstop, and the floor check below is the binding one.)
    const total = validateOrderIntent(
      baseIntent({ openPositions: [{ symbol: 'GBPUSD', riskUsd: 9 }], plannedRiskUsd: 2 }),
    );
    assert.ok(total.codes.includes('total_risk_above_cap'));
    // Existing USD 2 + new USD 2 = USD 4, worst case USD 9,996: allowed.
    assert.equal(
      validateOrderIntent(baseIntent({ openPositions: [{ symbol: 'GBPUSD', riskUsd: 2 }] })).ok,
      true,
    );
  });
  ok('validate: worst-case floor — equity 9992 + USD 2 risk ok (exactly the floor), 9991 blocked', () => {
    assert.equal(validateOrderIntent(baseIntent({ equity: 9_992 })).ok, true);
    const v = validateOrderIntent(baseIntent({ equity: 9_991 }));
    assert.equal(v.ok, false);
    assert.ok(v.codes.includes('worst_case_below_floor'));
    assert.equal(v.lossCapBreached, false); // floor not yet reached, so no close/pause actions
    assert.equal(v.actions.pauseMandate, false);
  });
  ok('validate: profit lock at USD 50 stops new trades and cancels pending', () => {
    const v = validateOrderIntent(
      baseIntent({ dailyRealizedPnl: 50, pendingOrders: [{ symbol: 'GBPUSD', riskUsd: 3 }] }),
    );
    assert.equal(v.ok, false);
    assert.equal(v.profitLockActive, true);
    assert.ok(v.codes.includes('profit_lock'));
    assert.equal(v.actions.stopNewTrades, true);
    assert.equal(v.actions.cancelPendingOrders, true);
    assert.equal(v.actions.closeOpenPositions, false);
    assert.equal(v.actions.pauseMandate, false);
  });
  ok('validate: loss cap at the floor sets close/cancel/pause action flags', () => {
    const v = validateOrderIntent(
      baseIntent({
        equity: 9_990,
        openPositions: [{ symbol: 'GBPUSD', riskUsd: 2 }],
        pendingOrders: [{ symbol: 'USDJPY', riskUsd: 2 }],
      }),
    );
    assert.equal(v.ok, false);
    assert.equal(v.lossCapBreached, true);
    assert.ok(v.codes.includes('loss_cap_breached'));
    assert.equal(v.actions.stopNewTrades, true);
    assert.equal(v.actions.cancelPendingOrders, true);
    assert.equal(v.actions.closeOpenPositions, true);
    assert.equal(v.actions.pauseMandate, true);
  });
  ok('validate: one exposure per pair and 3-slot cap (open + pending, amended 2026-12-17)', () => {
    assert.ok(
      validateOrderIntent(baseIntent({ pendingOrders: [{ symbol: 'EURUSD', riskUsd: 2 }] })).codes.includes(
        'duplicate_symbol',
      ),
    );
    // 2 open + 1 pending = 3 slots full: a fourth exposure is refused.
    const slots = validateOrderIntent(
      baseIntent({
        openPositions: [
          { symbol: 'GBPUSD', riskUsd: 2 },
          { symbol: 'USDJPY', riskUsd: 2 },
        ],
        pendingOrders: [{ symbol: 'AUDUSD', riskUsd: 2 }],
      }),
    );
    assert.ok(slots.codes.includes('exposure_slots_full'));
    // 1 open + 1 pending = 2 of 3 slots: still room for one more.
    assert.ok(
      !validateOrderIntent(
        baseIntent({
          openPositions: [{ symbol: 'GBPUSD', riskUsd: 2 }],
          pendingOrders: [{ symbol: 'USDJPY', riskUsd: 2 }],
        }),
      ).codes.includes('exposure_slots_full'),
    );
  });
  ok('validate: outside the Lagos window blocked', () => {
    assert.ok(validateOrderIntent(baseIntent({ now: at(16, 21, 30) })).codes.includes('outside_trading_window'));
    assert.ok(validateOrderIntent(baseIntent({ now: at(18, 20, 5) })).codes.includes('outside_trading_window'));
    assert.ok(validateOrderIntent(baseIntent({ now: at(19, 10) })).codes.includes('outside_trading_window'));
  });

  // ---- safety-first guardrails (capital protection first)
  ok('guardrail constants: 2-loss daily pause, USD 10 intraday drawdown pause', () => {
    assert.equal(MAX_CONSECUTIVE_LOSSES_PER_DAY, 2);
    assert.equal(MAX_INTRADAY_DRAWDOWN_USD, 10);
  });
  ok('guardrail: USD direction — XXXUSD buy is short USD, USDXXX buy is long USD', () => {
    assert.equal(usdDirectionFor('EURUSD', 'buy'), 'short');
    assert.equal(usdDirectionFor('EURUSD', 'sell'), 'long');
    assert.equal(usdDirectionFor('USDJPY', 'buy'), 'long');
    assert.equal(usdDirectionFor('USDJPY', 'sell'), 'short');
    assert.equal(usdDirectionFor('USDCAD', 'buy'), 'long');
    assert.equal(usdDirectionFor('EURGBP', 'buy'), null); // not a USD pair
    assert.deepEqual(
      usdDirectionCounts([
        { symbol: 'EURUSD', riskUsd: 2, side: 'buy' },
        { symbol: 'USDJPY', riskUsd: 2, side: 'buy' },
        { symbol: 'GBPUSD', riskUsd: 2 }, // no side: not counted
      ]),
      { long: 1, short: 1 },
    );
  });
  ok('guardrail: spread — at/below p90 ok, wider blocked, no reading blocked (never trade blind)', () => {
    assert.equal(spreadGuardCheck(0.43, 0.43).ok, true);
    assert.equal(spreadGuardCheck(0.2, 0.43).ok, true);
    assert.equal(spreadGuardCheck(0.44, 0.43).ok, false);
    assert.equal(spreadGuardCheck(null, 0.43).ok, false);
    assert.equal(spreadGuardCheck(undefined, 0.43).ok, false);
    assert.equal(spreadGuardCheck(5, undefined).ok, true); // guard off when no threshold supplied
    assert.ok(validateOrderIntent(baseIntent({ currentSpreadPips: 1.2, spreadP90ThresholdPips: 0.5 })).codes.includes('spread_above_p90'));
    assert.ok(validateOrderIntent(baseIntent({ currentSpreadPips: null, spreadP90ThresholdPips: 0.5 })).codes.includes('spread_unverified'));
    assert.equal(validateOrderIntent(baseIntent({ currentSpreadPips: 0.4, spreadP90ThresholdPips: 0.5 })).ok, true);
  });
  ok('guardrail: loss streak — 1 loss ok, 2 consecutive losses pause new entries for the day', () => {
    assert.equal(lossStreakCheck(0).ok, true);
    assert.equal(lossStreakCheck(1).ok, true);
    assert.equal(lossStreakCheck(2).ok, false);
    assert.equal(lossStreakCheck(-1).ok, false); // invalid count fails closed
    const paused = validateOrderIntent(baseIntent({ consecutiveLossesToday: 2 }));
    assert.equal(paused.ok, false);
    assert.ok(paused.codes.includes('loss_streak_pause'));
    assert.equal(paused.actions.stopNewTrades, true);
    assert.equal(paused.actions.pauseMandate, false); // day pause, not a mandate pause
    assert.equal(validateOrderIntent(baseIntent({ consecutiveLossesToday: 1 })).ok, true);
  });
  ok('guardrail: USD-direction cap — max 1 USD-long + 1 USD-short exposure at once', () => {
    // New EURUSD buy = USD-short; an existing GBPUSD buy is already USD-short.
    const blocked = validateOrderIntent(
      baseIntent({ openPositions: [{ symbol: 'GBPUSD', riskUsd: 2, side: 'buy' }] }),
    );
    assert.ok(blocked.codes.includes('usd_direction_cap'));
    // An existing USD-long (USDJPY buy) does not block a USD-short.
    assert.equal(
      validateOrderIntent(baseIntent({ openPositions: [{ symbol: 'USDJPY', riskUsd: 2, side: 'buy' }] })).ok,
      true,
    );
    // One long + one short already held: either direction for a third is blocked.
    const full = validateOrderIntent(
      baseIntent({
        openPositions: [
          { symbol: 'USDJPY', riskUsd: 2, side: 'buy' },
          { symbol: 'GBPUSD', riskUsd: 2, side: 'buy' },
        ],
      }),
    );
    assert.ok(full.codes.includes('usd_direction_cap'));
    // Exposures without a side are not counted by the correlation guard.
    assert.equal(
      validateOrderIntent(baseIntent({ openPositions: [{ symbol: 'GBPUSD', riskUsd: 2 }] })).ok,
      true,
    );
  });
  ok('guardrail: intraday drawdown — USD 10 fall from the day open pauses new entries (realised + unrealised)', () => {
    assert.deepEqual(intradayDrawdownCheck(10_000, 9_995).drawdownUsd, 5);
    assert.equal(intradayDrawdownCheck(10_000, 9_995).ok, true);
    assert.equal(intradayDrawdownCheck(10_000, 9_990).ok, false); // exactly USD 10 down
    assert.equal(intradayDrawdownCheck(undefined, 9_900).ok, true); // no baseline: guard off
    // A day that started with banked profit: 10,020 -> 10,010 is a USD 10
    // drawdown even though equity is far above the 9,990 floor.
    const v = validateOrderIntent(baseIntent({ equity: 10_010, dayStartEquityUsd: 10_020 }));
    assert.equal(v.ok, false);
    assert.ok(v.codes.includes('intraday_drawdown_pause'));
    assert.equal(v.lossCapBreached, false);
    assert.equal(v.intradayDrawdownUsd, 10);
    assert.equal(v.actions.stopNewTrades, true);
    assert.equal(validateOrderIntent(baseIntent({ equity: 10_011, dayStartEquityUsd: 10_020 })).ok, true);
  });

  // ---- sizing (USD 2 mandate risk)
  ok('size: rounds DOWN to the volume step, planned risk within budget', () => {
    const s = sizeForUsdRisk({
      riskUsd: 2,
      stopPips: 20,
      pipValuePerUnit: 0.0001, // EURUSD: 1 pip on 1 unit = USD 0.0001
      minUnits: 1000,
      stepUnits: 1000,
      maxUnits: 100_000,
    });
    assert.ok(s.ok);
    if (s.ok) {
      assert.equal(s.units, 1000); // raw 1000 exactly: 2 / (20 x 0.0001)
      assert.equal(s.plannedRiskUsd, 2);
    }
  });
  ok('size: refuses when minimum size over-risks, and risk above USD 2', () => {
    const min = sizeForUsdRisk({
      riskUsd: 2,
      stopPips: 100,
      pipValuePerUnit: 0.0001,
      minUnits: 1000,
      stepUnits: 1000,
      maxUnits: 100_000,
    });
    assert.equal(min.ok, false);
    if (!min.ok) assert.equal(min.minRiskUsd, 10);
    assert.equal(
      sizeForUsdRisk({ riskUsd: 2.01, stopPips: 20, pipValuePerUnit: 0.0001, minUnits: 1000, stepUnits: 1000, maxUnits: 100_000 }).ok,
      false,
    );
  });
  ok('size: maxUnits caps the size without exceeding the risk budget', () => {
    const s = sizeForUsdRisk({
      riskUsd: 2,
      stopPips: 10,
      pipValuePerUnit: 0.0001,
      minUnits: 1000,
      stepUnits: 1000,
      maxUnits: 3000,
    });
    assert.ok(s.ok);
    if (s.ok) assert.equal(s.units, 2000); // raw 2000, under the 3000 max
  });
  ok('size: streak-aware USD 1 still sizes (smaller) instead of refusing', () => {
    const s = sizeForUsdRisk({
      riskUsd: 1,
      stopPips: 10,
      pipValuePerUnit: 0.0001,
      minUnits: 1000,
      stepUnits: 1000,
      maxUnits: 100_000,
    });
    assert.ok(s.ok);
    if (s.ok) {
      assert.equal(s.units, 1000);
      assert.equal(s.plannedRiskUsd, 1);
    }
  });

  // ---- pending cancellation
  ok('pending: compliant order kept; invalidated/flipped/blackout/lock/cap cancelled', () => {
    const order = { symbol: 'EURUSD', expiresAtMs: at(16, 20, 55) };
    assert.equal(pendingCancelDecision(order, { now: WED_10 }).cancel, false);
    for (const ctx of [
      { invalidated: true },
      { trendFlipped: true },
      { blackoutApproaching: true },
      { profitLock: true },
      { lossCap: true },
    ]) {
      assert.equal(pendingCancelDecision(order, { now: WED_10, ...ctx }).cancel, true, JSON.stringify(ctx));
    }
  });
  ok('pending: missing, expired or non-compliant expiry cancelled; Friday 19:55 kept', () => {
    assert.ok(pendingCancelDecision({ symbol: 'EURUSD' }, { now: WED_10 }).codes.includes('missing_expiry'));
    assert.ok(
      pendingCancelDecision({ symbol: 'EURUSD', expiresAtMs: at(16, 9, 30) }, { now: WED_10 }).codes.includes(
        'expiry_reached',
      ),
    );
    assert.ok(
      pendingCancelDecision({ symbol: 'EURUSD', expiresAtMs: at(16, 21, 30) }, { now: WED_10 }).codes.includes(
        'expiry_not_compliant',
      ),
    );
    assert.equal(
      pendingCancelDecision({ symbol: 'EURUSD', expiresAtMs: at(18, 19, 55) }, { now: at(18, 10) }).cancel,
      false,
    );
    assert.equal(
      pendingCancelDecision({ symbol: 'EURUSD', expiresAtMs: at(18, 20, 30) }, { now: at(18, 10) }).cancel,
      true,
    );
  });

  // ---- fundamentals: blackout
  const cpi: CalendarEvent = makeFixtureEvent({
    id: 'usd-cpi',
    currency: 'USD',
    title: 'CPI m/m',
    impact: 'high',
    timeMs: at(16, 14),
    forecast: 0.3,
    previous: 0.2,
  });
  ok('blackout: 30 min either side of high-impact USD event blocks USD pairs only', () => {
    assert.equal(blackoutFor('EURUSD', [cpi], at(16, 13, 29)).blocked, false);
    assert.equal(blackoutFor('EURUSD', [cpi], at(16, 13, 30)).blocked, true); // boundary inclusive
    assert.equal(blackoutFor('GBPUSD', [cpi], at(16, 14, 30)).blocked, true);
    assert.equal(blackoutFor('EURUSD', [cpi], at(16, 14, 31)).blocked, false);
    assert.equal(blackoutFor('EURGBP', [cpi], at(16, 14)).blocked, false); // no USD leg
    const medium = { ...cpi, impact: 'medium' as const };
    assert.equal(blackoutFor('EURUSD', [medium], at(16, 14)).blocked, false);
  });
  ok('nextBlackoutStart: upcoming start, and current blackout start in the past', () => {
    assert.equal(nextBlackoutStart('EURUSD', [cpi], WED_10), at(16, 13, 30));
    assert.equal(nextBlackoutStart('EURUSD', [cpi], at(16, 13, 45)), at(16, 13, 30));
    assert.equal(nextBlackoutStart('EURUSD', [cpi], at(16, 15)), null);
    // Feeding a current blackout into the expiry calc must refuse placement.
    assert.equal(computePendingExpiry(at(16, 13, 45), nextBlackoutStart('EURUSD', [cpi], at(16, 13, 45))), null);
  });

  ok('calendar normalize: ForexFactory weekly JSON shape (country/date/High, All dropped)', () => {
    const events = normalizeCalendarEvents([
      { title: 'Official Bank Rate', country: 'GBP', date: '2026-12-17T07:00:00-05:00', impact: 'High', forecast: '4.25%', previous: '4.00%' },
      { title: 'G20 Meetings', country: 'All', date: '2026-12-17T07:00:00-05:00', impact: 'Low', forecast: '', previous: '' },
      { title: 'Bank Holiday', country: 'EUR', date: '2026-12-17T07:00:00-05:00', impact: 'Holiday', forecast: '', previous: '' },
    ]);
    assert.equal(events.length, 2);
    assert.equal(events[0]?.currency, 'GBP');
    assert.equal(events[0]?.impact, 'high');
    assert.equal(events[0]?.timeMs, Date.parse('2026-12-17T12:00:00Z')); // 13:00 Lagos
    assert.equal(events[0]?.actual, null); // FF feed carries no actual: surprise bias stays neutral
    assert.equal(blackoutFor('GBPUSD', events, Date.parse('2026-12-17T11:45:00Z')).blocked, true);
  });

  // ---- fundamentals: bias
  ok('bias: hot CPI / strong NFP strengthen, dovish rate / high unemployment weaken', () => {
    const events: CalendarEvent[] = [
      makeFixtureEvent({ id: 'a', currency: 'USD', title: 'CPI m/m', timeMs: WED_10 - 3_600_000, forecast: 0.3, actual: 0.5 }),
      makeFixtureEvent({ id: 'b', currency: 'EUR', title: 'ECB Interest Rate Decision', timeMs: WED_10 - 3_600_000, forecast: 3.25, actual: 3.0 }),
      makeFixtureEvent({ id: 'c', currency: 'GBP', title: 'Unemployment Rate', timeMs: WED_10 - 3_600_000, forecast: 4.0, actual: 4.4 }),
      makeFixtureEvent({ id: 'd', currency: 'AUD', title: 'Employment Change', timeMs: WED_10 - 3_600_000, forecast: 20_000, actual: 60_000 }),
    ];
    const bias = currencyBias(events, WED_10);
    assert.ok((bias.USD ?? 0) > 0.15, `USD ${bias.USD}`);
    assert.ok((bias.EUR ?? 0) < -0.15, `EUR ${bias.EUR}`);
    assert.ok((bias.GBP ?? 0) < 0, `GBP ${bias.GBP}`);
    assert.ok((bias.AUD ?? 0) > 0, `AUD ${bias.AUD}`);
    assert.equal(bias.JPY, 0);
    assert.ok(pairBias('EURUSD', events, WED_10) < -0.15); // EUR weak, USD strong
    assert.ok(pairBias('USDEUR', events, WED_10) > 0.15);
  });
  ok('bias: surprises decay with age; future/unreleased events contribute nothing', () => {
    const mk = (ageDays: number): CalendarEvent =>
      makeFixtureEvent({
        id: `cpi-${ageDays}`,
        currency: 'USD',
        title: 'CPI m/m',
        timeMs: WED_10 - ageDays * 86_400_000,
        forecast: 0.3,
        actual: 0.5,
      });
    const recent = currencyBias([mk(0)], WED_10).USD ?? 0;
    const old = currencyBias([mk(20)], WED_10).USD ?? 0;
    assert.ok(recent > old && old > 0, `recent ${recent} old ${old}`);
    const future = makeFixtureEvent({
      id: 'future',
      currency: 'USD',
      title: 'CPI m/m',
      timeMs: WED_10 + 3_600_000,
      forecast: 0.3,
      actual: 0.9,
    });
    assert.equal(currencyBias([future], WED_10).USD, 0);
    assert.equal(currencyBias([{ ...mk(0), actual: null }], WED_10).USD, 0);
  });

  // ---- fundamentals: gate
  ok('gate: WAIT in blackout; PASS outside with advisory bias alignment', () => {
    const events = [...buildFixtureEvents(WED_10), cpi];
    const wait = fundamentalGate('EURUSD', events, at(16, 13, 45), 'buy');
    assert.equal(wait.decision, 'WAIT');
    assert.equal(wait.allowed, false);
    // Fixture: dovish EUR rate + strong USD NFP -> EURUSD bias negative.
    const sell = fundamentalGate('EURUSD', buildFixtureEvents(WED_10), WED_10, 'sell');
    assert.equal(sell.decision, 'PASS');
    assert.ok(sell.biasScore < 0);
    assert.equal(sell.biasAlignment, 'supportive');
    const buy = fundamentalGate('EURUSD', buildFixtureEvents(WED_10), WED_10, 'buy');
    assert.equal(buy.decision, 'PASS'); // opposing bias is advisory, not a hard block
    assert.equal(buy.biasAlignment, 'opposing');
  });

  // ---- calendar sources
  await okAsync('fixture source: sorted, range-filtered copies', async () => {
    const source = new FixtureCalendarSource(buildFixtureEvents(WED_10));
    const all = await source.fetchEvents();
    assert.equal(all.length, 5);
    assert.ok(all.every((e, i) => i === 0 || (all[i - 1]?.timeMs ?? 0) <= e.timeMs));
    const upcoming = await source.fetchEvents({ fromMs: WED_10 });
    assert.ok(upcoming.every((e) => e.timeMs >= WED_10));
    assert.equal(upcoming.length, 3);
  });
  await okAsync('http source: generic JSON normalised, placeholders replaced', async () => {
    let seenUrl = '';
    const source = new HttpCalendarSource(
      async (url) => {
        seenUrl = url;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            events: [
              {
                id: 'x1',
                currency: 'usd',
                event: 'Nonfarm Payrolls',
                impact: '3',
                date: new Date(at(16, 14, 30)).toISOString(),
                forecast: '180K',
                previous: '160K',
                actual: null,
              },
              { currency: 'EUR', title: 'CPI y/y', importance: 'medium', timestamp: at(16, 12) / 1000, forecast: '2.1%', actual: '2.3%' },
              { junk: true },
            ],
          }),
        };
      },
      'https://calendar.example/feed?from={fromMs}&to={toMs}',
    );
    const events = await source.fetchEvents({ fromMs: WED_10, toMs: at(17, 10) });
    assert.ok(seenUrl.includes(`from=${WED_10}`));
    assert.equal(events.length, 2);
    assert.equal(events[0]?.currency, 'EUR');
    assert.equal(events[0]?.actual, 2.3);
    assert.equal(events[1]?.impact, 'high');
    assert.equal(events[1]?.forecast, 180_000);
  });
  await okAsync('http source: custom mapFn honoured; HTTP failure throws', async () => {
    const mapped = new HttpCalendarSource(
      async () => ({ ok: true, status: 200, json: async () => ({ rows: [[WED_10, 'USD', 'CPI m/m']] }) }),
      'https://calendar.example/custom',
      (raw) =>
        ((raw as { rows: Array<[number, string, string]> }).rows ?? []).map(([timeMs, currency, title], i) =>
          makeFixtureEvent({ id: `custom-${i}`, currency, title, timeMs }),
        ),
    );
    const events = await mapped.fetchEvents();
    assert.equal(events.length, 1);
    assert.equal(events[0]?.title, 'CPI m/m');

    const failing = new HttpCalendarSource(
      async () => ({ ok: false, status: 503, json: async () => ({}) }),
      'https://calendar.example/down',
    );
    await assert.rejects(() => failing.fetchEvents(), /HTTP 503/);
  });

  console.log(`\n${n} checks passed`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
