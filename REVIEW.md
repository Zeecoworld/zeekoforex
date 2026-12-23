# Sample Project Review — Isaac's cTrader sample

**Verdict: Matches with major fixes.** This is a real, well-built TypeScript
platform (Next.js + Netlify Functions + Supabase) with a genuinely disciplined
research pipeline — better backtest hygiene than most samples. But it does
**not** implement Isaac's mandate: the strategy is not Model A/B, risk is
percentage-based not USD 5/USD 10, there are no pending limit orders, no news
blackout, and no Lagos-hours/profit-lock rules. Use it as the chassis; replace
the strategy + risk layer with the mandate.

No secrets in the zip: no `.env`, no hardcoded credentials found. Note:
README references `.env.example` but it is missing from the zip — add it.
Token handling is good: AES-256-GCM encrypted in Supabase (`netlify/lib/crypto.ts`).

Verified by running: `npm ci` + `npm run typecheck` → clean.
`scripts/pipeline-selftest.ts` → 22 checks passed.
`scripts/study-selftest.ts` → noise correctly rejected, planted edge found.

## Scorecard

### 1. Stack and connection — PARTIAL
- PASS TypeScript, compiles clean (`package.json` typecheck script).
- PARTIAL Open API: WebSocket JSON variant, not protobuf
  (`netlify/lib/ctrader.ts:9,198` JSON payloads, heartbeat present `:196`).
  JSON is a supported Open API encoding, but no generated .proto types.
- FAIL OAuth refresh: token is pasted manually (README step 2), no refresh
  flow; when it expires, trading stops until re-paste.
- PARTIAL Reconnect/reconciliation: per-invocation connections in Netlify
  functions (stateless, re-reads state each run) — acceptable, but no
  long-lived socket reconnect logic because there is no long-lived process.
- PASS Demo/live guard: live blocked unless `CTRADER_ENVIRONMENT=live` AND
  `ALLOW_LIVE_TRADING=true` (`execute-strategy.mts:84`), plus pipeline gate
  requiring 30+ demo trades / 28+ days / PF 1.1+ before live (`:348`).

### 2. Strategy = Model A + B — FAIL (different strategy)
- Modes are EMA/RSI trend-pullback, mean reversion, breakout,
  breakout-continuation, HH/HL structure (`strategy.ts:29`). No D1/H4/H1/M15
  alignment, no liquidity sweep/BOS/CHoCH/retest Model A.
- No pending limit orders at all: market orders only
  (`ctrader.ts:67,534` ORDER_TYPE_MARKET). Model B impossible as-is.
- RR below mandate: trend-pullback 1.5, mean reversion 1:1, structure 1.5
  (`strategy.ts:145-146`, README) vs required >= 1:2.
- Instruments not restricted to 7 majors; XAUUSD in study set
  (`lib/pipeline.ts:45`), gold explicitly supported in README.
- PASS No martingale/grid/averaging-down found.

### 3. Risk caps — FAIL (percentage, not mandate dollars)
- Daily loss 2%, max 5 trades/day, stop after 5 losses (`risk.ts`) — sensible,
  but no USD 10 total cap, no USD 9,990 floor, no USD 5/trade, no USD 10
  total open+pending, no USD 50 profit lock.
- Sizing: structure mode 1% of balance = USD 100 risk on USD 10k, 20x mandate
  (`strategy.ts:162`). Live caps exist (0.25%, 1000 units) but still not USD 5.
- PASS Sizing rounds down, refuses if minimum size over-risks (README sizing,
  `lib/sizing.ts`); SL/TP always attached on market orders (`ctrader.ts:499`).

### 4. Timing, expiry, news — FAIL
- No Africa/Lagos 09:00-21:00 window; sessions are UTC London/NY filters and
  market-hours idle Fri-Sun (`market-hours.ts`). Weekend holding possible for
  open positions (only new-trade idle).
- No pending expiry (no pending orders), no economic calendar, no news
  blackout anywhere in code.

### 5. Safety and correctness — PARTIAL/PASS
- PASS Pure strategy engine (`evaluateStrategy`, `strategy.ts:479`) reused by
  backtest (`backtest.ts:33`) and execution — same engine, good design.
- PARTIAL Idempotency: order label/comment set (`ctrader.ts:539`), pipeline
  gates strong, but no client-order-id dedupe / uncertain-outcome
  reconciliation before retry found.
- PASS Journal: Supabase trade journal + bot trades + stats
  (`components/Journal.tsx`, migrations). WAIT reasons less complete than
  mandate journal.
- PASS Secrets via env, encrypted token storage.

### 6. Backtesting — PASS (strongest part)
- Same engine, entry at next bar open, spread paid, stop-before-target
  conservative intrabar handling (`backtest.ts:14,37,53`).
- Sealed holdout final exam excluded from dev numbers (`backtest.ts:88-93`),
  both-halves profitability, PF/win-rate/expectancy reported (`:146-151`).
- Research pipeline: measured spreads (p90, 300+ readings/3+ days) before
  rules can exist, multiple-testing-adjusted significance, frozen rules,
  one-shot unseen-data backtest, demo gate before live (README pipeline).
- Gaps vs mandate: no slippage/commission beyond spread-extra-pips, no news
  blackout or pending-expiry modelling, metrics in pips/% not USD 5-risk
  losing-streak survival, no per-Model A/B split (models don't exist here).

## Critical fixes, in order
1. **Mandate risk layer**: hard USD 5/trade, USD 10 total open+pending,
   USD 9,990 floor stop/cancel/close/pause, USD 50 profit lock, RR >= 1:2
   enforced in engine, 7 majors allowlist. Replace % sizing defaults.
2. **Model A/B engine + limit orders**: multi-timeframe structure rules,
   pending limit placement with verified expiry, max 2 pending/one per pair,
   cancellation rules. Requires Open API limit-order + expiry support in
   `ctrader.ts`.
3. **News blackout + Lagos hours**: calendar feed, 30-min blackout,
   09:00-21:00 Africa/Lagos entries, Friday cutoff, no weekend holding.
4. OAuth token refresh; add missing `.env.example`; order idempotency keys
   with uncertain-outcome reconciliation.

## What to run first
Deploy with `CTRADER_ENVIRONMENT=demo`, `ALLOW_LIVE_TRADING` unset. Connect
demo ending 6548 read-only, run spread sampling + a study, and the smoke test
on demo only. Do not switch any strategy on for trading until fixes 1-3 land;
current defaults risk ~USD 100/trade at 1% on a USD 10k account.
