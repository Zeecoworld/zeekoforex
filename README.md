# cTrader Trading Platform

Next.js dashboard + Supabase + Netlify Functions (cTrader Open API, Pepperstone-compatible).

- **Overview**: live balance, equity, open P&L, margin, open positions and 14-day closed trades from your cTrader account.
- **Strategies**: exactly 3 intraday strategies (London session range breakout with retest — dead, failed every backtest; range mean reversion Bollinger+RSI with ADX<20; trend-pullback continuation, EMA trend on D1+H4 + H1 EMA pullback + M15 confirmation), built in Research pipeline from backtested rules (bot checks every 5 min). Model A/B is retired.
- **Bot trades**: orders placed by the bot, updating live via Supabase Realtime.
- **Connection**: link your cTrader account (token is AES-256-GCM encrypted in Supabase).

## Deploy
1. **Supabase**: run `supabase/migrations/*.sql` in the SQL editor (in filename order; the newest one is
   `20261223000005_trend_pullback.sql`). Enable Email auth. Then, under **Authentication → URL Configuration**, set
   **Site URL** to your deployed site (e.g. `https://YOUR-SITE.netlify.app`) and add that same URL plus
   `http://localhost:3000` to **Redirect URLs** — without this, sign-up confirmation and password-recovery
   emails link to the wrong place and recovery silently fails.
2. **cTrader Open API app**: register at https://openapi.ctrader.com to get a Client ID and Secret.
   Use the app's Playground to authorize your cTID (scope: trading) and copy the access token.
3. **Netlify**: import the repo (settings come from `netlify.toml`) and add every variable from `.env.example`
   (`TOKEN_ENCRYPTION_KEY`: `openssl rand -base64 32`). Keep `CTRADER_ENVIRONMENT=demo` while testing.
4. Open the site, sign up, then go to **Connection**: paste the token, **Find my accounts**, pick your
   Pepperstone demo account, **Verify & save**. Forgot the dashboard password? Enter your email on the sign-in
   screen and tap **Forgot password?** — Supabase emails a recovery link that opens a "Set a new password"
   screen. If you also forgot which email you used, check **Supabase → Authentication → Users**.
5. Go to **Strategies > Research pipeline**: wait for spread readings to turn READY, write rules for one strategy + pair (15 rule sets total: 3 strategies x 5 pooled pairs),
   run each backtest once, read the pooled verdict per strategy, and create a demo strategy only from a per-pair PASS. Switch it on to let the bot trade it.

The live account views call `/.netlify/functions/*`, so they work on the deployed site or with `netlify dev`
(plain `npm run dev` only serves the UI).

## Research pipeline (required order)
Nothing can be skipped. The database (migrations through
`20261223000005_trend_pullback.sql`) and the bot enforce it. Exactly THREE
strategies exist; Model A/B (v1-v3 all failed their backtests) is retired —
its spent rule sets can be cleared out of sight and can never be
backtested or traded again. London breakout is dead too (failed every
backtest and discovery run) and must never be revived or tweaked.

0. **Measure real spreads**: sampled every 5 minutes; rule sets use the p90
   once there are 300+ readings over 3+ days, and the live scan refuses to
   trade when the current spread is wider than that p90.
0b. **Discovery (optional, instead of hand-writing rules)**: Strategies >
   Research pipeline > "Discovery — let the bot search for rules". Pick a
   strategy, hit **Run discovery**. The bot tries up to 60 parameter
   variations per pair (hard cap 120, seeded/deterministic) over 3 years of
   history, keeps only the ones that ALSO survive a sealed 180-day
   validation window (in-sample gate: 30+ trades, expectancy >= 0.1R, PF >=
   1.2, net > 0, no cap halt, worst streak < USD 10; validation gate: 10+
   trades, expectancy > 0, PF >= 1.0, net > 0, no cap halt, worst streak <
   USD 10), and shows the top 3 with in-sample + validation numbers.
   **Discovery only suggests**: "Use this rule" prefills the rule form with
   those exact parameters and a reason stating the numbers — you still write
   the frozen rule set and it still gets its one-shot backtest. No survivors
   is a valid answer; never loosen the gates to force one. Risk is fixed and
   never searched (USD 2/trade, USD 10 cap, RR >= 2, flat by 21:00).
1. **Write rules** (Strategies > Research pipeline): pick ONE strategy
   (London breakout, range mean reversion, or trend pullback), one pair, and why it should
   work (min 40 chars). Frozen, versioned per (strategy, pair). Spent FAIL
   versions can be cleared (archived/hidden, kept as audit history).
2. **Backtest once** per rule set: up to 3 years of past M15 data requested
   from cTrader (actual bars/from/to stored in the result if the broker
   returns less — shorter history is reported, never silently claimed),
   H1 resampled, spread + slippage, next-bar market fills, flat by 21:00
   Lagos daily, last 180 days sealed holdout. **15 backtests total**
   (3 strategies x EURUSD/GBPUSD/USDJPY/AUDUSD/USDCAD).
3. **Demo trade**: only from a per-pair PASS. **Live, small**: only after
   30+ closed demo trades over 28+ days, net profit, PF >= 1.1, plus
   `CTRADER_ENVIRONMENT=live` and `ALLOW_LIVE_TRADING=true`.

## Intelligence upgrade (NEW version only — 2026-12-19, disabled by default)

The existing passing AUDUSD mean-reversion rule (ADX max 30, Bollinger(30,2.5),
RSI(10) high 75) is **untouched** and its PASS still applies to the fixed
stop/target version only. The upgrade is a separate rule version: tick
**"Intelligence upgrade"** when writing a new rule set in the Research
pipeline, then run its one-shot backtest — it needs its own PASS before demo.
Plain rule sets behave exactly as before.

What it adds, all modelled in the backtest (so the backtest verdict judges the
upgraded version, not the fixed one):

- **Trade management**: stop to breakeven at +1R; trailing stop from +1.5R,
  10 pips behind the best favourable price (never widens, never worse than
  breakeven); close early if H4 **and** D1 both flip against the position, or
  a high-impact news blackout starts within 30 minutes. Backtest result
  shows management exits (breakeven / trailing / trend-flip / news closes);
  the news close is NOT modelled in the backtest (no historical calendar
  feed — same documented limit as the entry blackout), so live can exit
  earlier, which only reduces exposure.
- **Hard no-counter-trend rule (Isaac, 2026-12-19)**: buy only in an
  uptrend, sell only in a downtrend — never counter-trend. A long needs
  D1/H4/H1 up or at minimum not down; a short needs them down or at minimum
  not up. ANY timeframe against the trade rejects the setup, recorded as
  **counter-trend** in the daily summary. Honest consequence: this is strict
  for mean reversion, whose entries fade a short-term move — in a range the
  timeframes read flat and pass, but a sharp move to the band edge can read
  as a trend and block the entry. If the upgraded mean-reversion backtest
  fails on sample size, that is the rule working as specified, not a bug.
- **Multi-timeframe direction + setup-quality score (0–6)**: direction
  alignment (0–2), risk vs H1 ATR (0–1), session room (0–1), volatility or
  S/R level strength (0–1), market moving (0–1). Entries only at or above
  `minQualityScore` (default 3, tunable 0–6) — otherwise WAIT.
- **Support / resistance**: swing highs/lows from H1/H4 history (clustered,
  counted by touches). Entries must sit within 15 pips of a level (mean
  reversion: near the band edge AND near a level); the stop goes beyond the
  level that invalidates the idea; the 2R target must sit before the
  opposing level. A tested level (≥2 touches) earns the quality point.
  Failed setups name the level, price, touches and distance in the daily
  summary.
- **Surprise bias stays neutral (free sources only)**: no free, reliable,
  multi-currency feed carries actuals + forecast for all 7 majors (FRED is
  US-only with no forecasts; XOOMAR is US-only with null forecasts; the
  multi-currency feeds with consensus are paid). Blackouts keep working off
  the free ForexFactory JSON calendar. The bias machinery works automatically
  from any feed that carries actuals — only the URL would change, no code.
- **Daily summary** (Overview tab): per-Lagos-day trades, wins/losses,
  realised P/L, open positions, equity, and what was skipped and why
  (spread, news, quality, counter-trend, support/resistance, guardrail,
  no setup) — plus pair-bias scores from the calendar.

No new migration, no new env vars, no paid services, `ALLOW_LIVE_TRADING`
stays false. Verified: typecheck clean, `npm test` clean (143 checks total:
intelligence 24, discovery 12, mandate-backtest 8, mandate 38, oauth 12,
pipeline 29, two-strategies 19).

## The 3 strategies (strict risk, intraday only)
Parameters: `{"mode":"two_strategy","strategy":"london_breakout"|"range_mean_reversion"|"trend_pullback","backtestYears":3}`
plus an optional `params` object (discovery parameters, server-validated;
absent = defaults). Tunable: London range start/end/cutoff, retest window,
breakout buffer, range width vs ATR, RR target; mean reversion Bollinger
period/mult, RSI period/thresholds, ADX period/max, RR target; trend
pullback EMA fast/slow, pullback EMA period, pullback distance/lookback,
stop buffer, RR target. Never
tunable: session (09:00-21:00 Lagos, flat by 21:00), risk (USD 2/trade,
USD 10 cap), RR < 2.
on the 7 majors. Hard rules (`netlify/lib/mandate.ts`, unchanged): USD 2/trade
(USD 1 after a loss today), USD 10 total, USD 9,990 floor, USD 50 daily
profit lock, RR >= 1:2, max 3 open / 2 pending / 3 combined, one exposure
per pair, Lagos 09:00-21:00 weekdays, **flat by 21:00 every day**, one
trade per pair per day, 30-min news blackout, spread guard, 2-loss daily
pause, USD-direction cap, intraday drawdown pause. Market entries only —
neither strategy places pending orders, so no pending-expiry path is used.

1. **London session range breakout with retest** (`london_breakout`):
   range = 09:00-11:00 Lagos M15 bars; range width must be sane vs H1
   ATR(14) (not too narrow/wide — no chase); first M15 close beyond the
   range (+2p) after 11:00; entry only on a retest bar within 8 M15 bars
   and by 16:00 Lagos that dips to the range edge and closes back outside
   it. Close back inside the range, or a run of a full range width
   without retesting, kills the setup for the day. Stop beyond the retest
   low, target exactly 2R. **DEAD: failed every backtest and discovery
   run — never revive or tweak it.**
2. **Range mean reversion** (`range_mean_reversion`): H1 Bollinger(20,2) +
   RSI(14), ONLY when ADX(14) < 20 (no strong trend). Prior H1 close
   outside the band with RSI <30/>70, last H1 close back inside with RSI
   turning. Target exactly 2R through the middle band; if 2R would exit
   the opposite band, or entry is already past the middle band, the trade
   is skipped (RR rule never diluted). Stop beyond the extreme. Entries
   on H1 closes only, last entry 19:30 Lagos.
3. **Trend pullback** (`trend_pullback`, added 2026-12-23): EMA trend
   aligned on D1 AND H4 (EMA(20) > EMA(50) on both for long, below on
   both for short); price pulls back to the H1 EMA(20) zone (extreme
   within 5p of the EMA in the last 6 H1 bars) and the last H1 close is
   back on the trend side of the EMA; enter on an M15 confirmation close
   back in trend direction. Stop beyond the pullback extreme (+2p
   buffer), target exactly 2R, last entry 19:30 Lagos. Needs H4/D1 bars,
   so the live scan always fetches them for this strategy.

**Donchian/Turtle is deliberately NOT used**: multi-day holding conflicts
with the no-overnight mandate.

Honest note: well-known != profitable. The original sample's breakout and
mean-reversion pattern studies said NO EDGE (2026-12-11). These are fresh
full-trade tests with session/range filters, costs, risk caps and a sealed
holdout — not a resurrection of those studies. **FAIL = kill the strategy,
do not tweak it into a pass.** Backtest PASS does not guarantee profit.

Fundamentals: `CALENDAR_JSON_URL` JSON calendar (free ForexFactory weekly
export parses as-is; no actuals, so surprise bias stays neutral). 30-min
high-impact blackout = WAIT. No/failed/empty calendar = no new trades.
Historical news blackout is NOT modelled in backtests (no free past feed);
the live scan enforces it. That caveat is stored in every result.

### Pooled verdict per strategy
Each strategy is judged pooled across EURUSD, GBPUSD, USDJPY, AUDUSD,
USDCAD on the latest version of that strategy+pair — no pair dropped for
losing. INCOMPLETE until all 5 backtests for that strategy are done; a
partial set can never pass. Gate: >=30 pooled trades, expectancy >=0.1R,
pooled PF >=1.2 (exact from stored gross win/loss, never estimated), net
> USD 0, no loss-cap halt, worst streak loss strictly < USD 10, breadth
>=3/5 pairs net >= 0. Honest limit: five separate per-pair simulations,
each with its own USD 10 cap — not a joint portfolio simulation. Pooled
YES does not unlock a demo strategy; per-pair PASS still required.

Suggested reason text — London breakout (swap the pair name):
> London breakout 2026-12-17: 09:00-11:00 Lagos range breakout with retest, target 2R, flat by 21:00, USD 2/trade (USD 1 after a loss) inside the USD 10 cap on EURUSD; judged pooled across 5 pairs, FAIL means kill it, not tweak it.

Suggested reason text — mean reversion (swap the pair name):
> Range mean reversion 2026-12-17: H1 Bollinger(20,2)+RSI extreme only when ADX<20, re-entry close inside the band, target 2R inside the opposite band, flat by 21:00, USD 2/trade inside the USD 10 cap on EURUSD; judged pooled across 5 pairs, FAIL means kill it.

Suggested reason text — trend pullback (swap the pair name):
> Trend pullback 2026-12-23: D1+H4 EMA(20/50) trend aligned, H1 pullback to the EMA zone, M15 confirmation close back in trend direction, target 2R, flat by 21:00, USD 2/trade inside the USD 10 cap on EURUSD; judged pooled across 5 pairs, FAIL means kill it, not tweak it.

OAuth refresh rotates tokens when expiry is stored; endpoint form verified
against Spotware docs 2026-12-16. Run `npm test` + `npm run typecheck`.

### Safety-first guardrails (capital protection first)
Enforced in `validateOrderIntent` on every live scan and modelled in the backtest (`guardrailSkips` in the result):
- **Spread guard**: no trade when the current spread for the pair is wider than its measured p90 threshold (the bot
  samples live quotes once per cycle; no reading means no trade).
- **Daily loss-streak pause**: no new entry after 2 consecutive losing trades that day.
- **USD-direction cap**: at most 1 USD-long + 1 USD-short exposure at once (every major is a USD bet, so this also caps
  the book at 2 concurrent opposite-direction exposures).
- **Intraday drawdown pause**: no new entry once equity (realised + unrealised) has fallen USD 10 from the start of the
  Lagos day — so a day that started with banked profit is protected too, not just the USD 9,990 floor.

## Market hours and email alerts
- The bot idles from Friday 17:00 to Sunday 17:00 New York time (21:00 UTC in summer, 22:00 UTC in winter), so it
  follows the US clock change by itself. Nothing is needed to "start" it: once the market opens, the 5-minute
  cycle runs any strategy that is switched on (strategy scans evaluate on M15/H1 closes).
- Optional Sunday "market is open" email via Brevo: set `BREVO_API_KEY` and `NOTIFY_FROM_EMAIL` (a sender verified in
  Brevo) in Netlify, redeploy, optionally `NOTIFY_TO_EMAIL` to deliver alerts to a different inbox than your login email, redeploy, then use
  **Connection > Send me a test email** to verify.

## Trade desk
- **Position-size calculator**: pick a pair, a risk % (capped at 0.5%) and a stop distance; it returns the number of units so
  that a stop-out loses a fixed amount of your account, using your real balance and the live pip value in your account
  currency. It rounds DOWN to the broker's step and refuses when even the minimum size would over-risk.
- **Trade journal**: log each manual trade (setup, size, stop) and its result in pips. Shows win rate, expectancy in R
  and results per setup, and warns until a setup has 30+ closed trades.
- Needs the `ct_journal_entries` table: run `supabase/migrations/20261030120000_trade_journal.sql` (safe to re-run).

## Mandate sizing
- Units come from a USD risk budget (USD 2 max per trade, USD 1 after a loss today): `rawUnits = riskUsd / (stopPips x pipValuePerUnit)`,
  rounded DOWN to the broker's volume step, never up. If the minimum size would risk more than the budget, the trade
  is refused instead of taken oversized. See `sizeForUsdRisk` in `netlify/lib/mandate.ts`.
