/**
 * Economic-calendar fundamentals: news blackouts and a decaying surprise bias.
 *
 * Pure and pluggable: calendar data arrives through a CalendarSource (fixture
 * for tests/backtests, HTTP for a real feed). Nothing here places trades.
 *
 * SURPRISE BIAS — FREE SOURCES ONLY (2026-12-19, Isaac's instruction: no
 * paid calendar feed, no paid news API). The bias machinery below
 * (currencyBiasDetails / pairBias) works from ANY feed that carries
 * actual vs forecast — point CALENDAR_JSON_URL at one and it activates
 * with no code change. But the feed in use today, the free ForexFactory
 * weekly JSON, carries NO actuals, so bias is neutral (0) in production.
 * Free alternatives were checked on 2026-12-19 and none is a reliable
 * multi-currency replacement: FRED is free with a key but US-only and
 * publishes release dates, not forecasts or live results; XOOMAR is free
 * with no key but US-only, and its forecast is always null (no consensus
 * exists in its feed), so actual-vs-forecast surprise cannot be computed
 * from it; Helious has a free tier (100 credits/month, 1 day of history)
 * but is a small third-party vendor, not a reliable production feed; the
 * full multi-currency calendars with consensus (Trading Economics,
 * Finnhub calendar, FMP calendar) are paid. So: blackouts keep working
 * off the free ForexFactory feed, surprise bias stays neutral, and no
 * data is invented. If a free feed with actuals + forecast for all 7
 * majors appears, this file needs no change — only the URL.
 *
 * How the gate may be used — and how it may not:
 *  - WAIT inside a high-impact blackout is a hard stop for new entries.
 *  - The bias score is advisory context for the strategy only. A supportive
 *    bias never overrides mandate.ts: it cannot raise the USD 2 / USD 10 risk
 *    caps, lower the 1:2 RR bar, extend the Lagos window, excuse a blackout,
 *    or turn an invalid setup into a trade. PASS here is not permission to
 *    trade; validateOrderIntent and the strategy must still pass.
 *  - If no calendar is available, news risk has NOT been checked. Callers
 *    must surface that instead of treating an empty event list as "clear"
 *    (an empty list passed here simply means no known blackout/bias).
 */

export type CalendarImpact = 'high' | 'medium' | 'low';

export interface CalendarEvent {
  id: string;
  /** ISO currency code, e.g. 'USD'. */
  currency: string;
  title: string;
  impact: CalendarImpact;
  /** Event release time, epoch ms. */
  timeMs: number;
  forecast?: number | null;
  previous?: number | null;
  actual?: number | null;
}

export interface CalendarRange {
  /** Inclusive lower bound, epoch ms. */
  fromMs?: number;
  /** Exclusive upper bound, epoch ms. */
  toMs?: number;
}

export interface CalendarSource {
  fetchEvents(range?: CalendarRange): Promise<CalendarEvent[]>;
}

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

export const MAJOR_CURRENCIES = ['USD', 'EUR', 'GBP', 'JPY', 'CHF', 'AUD', 'CAD', 'NZD'] as const;
export const DEFAULT_BLACKOUT_MINUTES = 30;
/** |bias| at/above this counts as supportive/opposing rather than neutral. */
export const BIAS_ALIGNMENT_THRESHOLD = 0.15;

function inRange(event: CalendarEvent, range?: CalendarRange): boolean {
  if (!range) return true;
  if (range.fromMs !== undefined && event.timeMs < range.fromMs) return false;
  if (range.toMs !== undefined && event.timeMs >= range.toMs) return false;
  return true;
}

const byTime = (a: CalendarEvent, b: CalendarEvent): number => a.timeMs - b.timeMs;

/** In-memory source for tests, backtests and offline fixtures. */
export class FixtureCalendarSource implements CalendarSource {
  private readonly events: CalendarEvent[];

  constructor(events: CalendarEvent[]) {
    this.events = [...events].sort(byTime);
  }

  async fetchEvents(range?: CalendarRange): Promise<CalendarEvent[]> {
    return this.events.filter((e) => inRange(e, range)).map((e) => ({ ...e }));
  }
}

// ---------------------------------------------------------------------------
// Generic JSON calendar over HTTP
// ---------------------------------------------------------------------------

export interface CalendarFetchResponse {
  ok: boolean;
  status?: number;
  json(): Promise<unknown>;
}

export type CalendarFetch = (
  url: string,
  init?: { headers?: Record<string, string> },
) => Promise<CalendarFetchResponse>;

/** Maps a provider's raw JSON payload to calendar events. */
export type CalendarMapFn = (raw: unknown) => CalendarEvent[];

/**
 * HTTP calendar source with an injected fetch (global fetch in production, a
 * stub in tests). Without a mapFn, common JSON shapes are normalised by
 * normalizeCalendarEvents. The URL may contain {fromMs} / {toMs} placeholders,
 * replaced from the requested range (empty string when unbounded); provider
 * specific query parameters are the caller's responsibility. Events are also
 * filtered to the range client-side. Non-2xx responses throw — a failed
 * calendar fetch must never be mistaken for "no news".
 */
export class HttpCalendarSource implements CalendarSource {
  constructor(
    private readonly fetchImpl: CalendarFetch,
    private readonly url: string,
    private readonly mapFn?: CalendarMapFn,
    private readonly options?: { headers?: Record<string, string> },
  ) {}

  async fetchEvents(range?: CalendarRange): Promise<CalendarEvent[]> {
    const url = this.url
      .replaceAll('{fromMs}', range?.fromMs !== undefined ? String(range.fromMs) : '')
      .replaceAll('{toMs}', range?.toMs !== undefined ? String(range.toMs) : '');
    const response = await this.fetchImpl(url, { headers: this.options?.headers });
    if (!response.ok) {
      throw new Error(`calendar fetch failed: HTTP ${response.status ?? 'unknown'} for ${url}`);
    }
    const raw: unknown = await response.json();
    const events = this.mapFn ? this.mapFn(raw) : normalizeCalendarEvents(raw);
    return events
      .map(sanitizeEvent)
      .filter((e): e is CalendarEvent => e !== null && inRange(e, range))
      .sort(byTime);
  }
}

/** Parses calendar numbers like "3.2%", "250K", "1.2M", "-0.4", 180000. */
export function parseCalendarNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().replace(/,/g, '');
  const match = /^([+-]?\d+(?:\.\d+)?)\s*([KMB])?%?$/i.exec(cleaned);
  if (!match) return null;
  const base = Number(match[1]);
  const suffix = (match[2] ?? '').toUpperCase();
  const multiplier = suffix === 'K' ? 1_000 : suffix === 'M' ? 1_000_000 : suffix === 'B' ? 1_000_000_000 : 1;
  const parsed = base * multiplier;
  return Number.isFinite(parsed) ? parsed : null;
}

function parseTimeMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Epoch seconds vs milliseconds: current seconds ~1.7e9, ms ~1.7e12.
    return value < 1e11 ? value * 1000 : value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) return parseTimeMs(Number(trimmed));
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function normalizeImpact(value: unknown, title: string): CalendarImpact {
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw === 'high' || raw === '3' || raw === '***') return 'high';
  if (raw === 'medium' || raw === 'med' || raw === '2' || raw === '**') return 'medium';
  if (raw === 'low' || raw === '1' || raw === '*' || raw === 'holiday') return 'low';
  // Unknown/missing impact: treat known market-movers as high rather than
  // silently letting a rate/CPI/NFP release slip past the blackout.
  return classifyEventTitle(title) !== null ? 'high' : 'low';
}

function sanitizeEvent(event: CalendarEvent): CalendarEvent | null {
  if (!event || typeof event !== 'object') return null;
  const currency = String(event.currency ?? '').trim().toUpperCase();
  const title = String(event.title ?? '').trim();
  const timeMs = Number(event.timeMs);
  if (!/^[A-Z]{3}$/.test(currency) || title === '' || !Number.isFinite(timeMs)) return null;
  return {
    id: String(event.id ?? `${currency}-${title}-${timeMs}`),
    currency,
    title,
    impact: normalizeImpact(event.impact, title),
    timeMs,
    forecast: parseCalendarNumber(event.forecast),
    previous: parseCalendarNumber(event.previous),
    actual: parseCalendarNumber(event.actual),
  };
}

/**
 * Normalises common calendar JSON shapes: a bare array, or an object with an
 * events/data/results/items/calendar array. Field aliases: id/eventId,
 * currency/ccy/country (ForexFactory weekly JSON uses country + date +
 * High/Medium/Low/Holiday, no actual value), title/event/name, impact/importance, timeMs/timestamp/date/
 * datetime/time, forecast/previous/actual. Unusable rows are dropped.
 */
export function normalizeCalendarEvents(raw: unknown): CalendarEvent[] {
  let rows: unknown[] = [];
  if (Array.isArray(raw)) {
    rows = raw;
  } else if (raw && typeof raw === 'object') {
    const record = raw as Record<string, unknown>;
    for (const key of ['events', 'data', 'results', 'items', 'calendar']) {
      if (Array.isArray(record[key])) {
        rows = record[key] as unknown[];
        break;
      }
    }
  }
  const events: CalendarEvent[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    const currency = String(r.currency ?? r.ccy ?? r.country ?? '').trim().toUpperCase();
    const title = String(r.title ?? r.event ?? r.name ?? '').trim();
    const timeMs = parseTimeMs(r.timeMs ?? r.timestamp ?? r.date ?? r.datetime ?? r.time);
    if (!/^[A-Z]{3}$/.test(currency) || currency === 'ALL' || title === '' || timeMs === null) continue;
    events.push({
      id: String(r.id ?? r.eventId ?? `${currency}-${title}-${timeMs}`),
      currency,
      title,
      impact: normalizeImpact(r.impact ?? r.importance, title),
      timeMs,
      forecast: parseCalendarNumber(r.forecast),
      previous: parseCalendarNumber(r.previous),
      actual: parseCalendarNumber(r.actual),
    });
  }
  return events.sort(byTime);
}

// ---------------------------------------------------------------------------
// Symbol currencies and blackouts
// ---------------------------------------------------------------------------

/** ['EUR', 'USD'] for EURUSD (slashes/spaces tolerated), or null if unparsable. */
export function symbolCurrencies(symbol: string): [string, string] | null {
  const cleaned = String(symbol ?? '').toUpperCase().replace(/[^A-Z]/g, '');
  if (cleaned.length !== 6) return null;
  return [cleaned.slice(0, 3), cleaned.slice(3, 6)];
}

export interface BlackoutStatus {
  /** True when now is within +/- mins of a high-impact event for either leg. */
  blocked: boolean;
  inBlackout: boolean;
  symbol: string;
  currencies: [string, string] | null;
  event?: CalendarEvent;
  /** Blackout window for the blocking event, epoch ms (inclusive). */
  startsAtMs?: number;
  endsAtMs?: number;
  reason: string;
}

function relevantHighImpact(symbol: string, events: CalendarEvent[]): CalendarEvent[] {
  const currencies = symbolCurrencies(symbol);
  if (!currencies) return [];
  return events
    .filter((e) => e.impact === 'high' && currencies.includes(e.currency.toUpperCase()))
    .sort(byTime);
}

/**
 * High-impact blackout check: blocked from `mins` before to `mins` after a
 * high-impact release affecting either currency in the pair (boundaries
 * inclusive). An unparsable symbol fails closed (blocked).
 */
export function blackoutFor(
  symbol: string,
  events: CalendarEvent[],
  now: Date | number,
  mins: number = DEFAULT_BLACKOUT_MINUTES,
): BlackoutStatus {
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const currencies = symbolCurrencies(symbol);
  const cleanSymbol = String(symbol ?? '').toUpperCase().replace(/[^A-Z]/g, '');
  if (!currencies) {
    return {
      blocked: true,
      inBlackout: true,
      symbol: cleanSymbol,
      currencies: null,
      reason: `cannot parse currencies from symbol "${String(symbol)}"; failing closed`,
    };
  }
  const windowMs = Math.max(0, mins) * MINUTE_MS;
  const blocking = relevantHighImpact(symbol, events)
    .filter((e) => Math.abs(nowMs - e.timeMs) <= windowMs)
    .sort((a, b) => Math.abs(nowMs - a.timeMs) - Math.abs(nowMs - b.timeMs))[0];
  if (!blocking) {
    return {
      blocked: false,
      inBlackout: false,
      symbol: cleanSymbol,
      currencies,
      reason: `no high-impact ${currencies.join('/')} event within ${mins} minutes`,
    };
  }
  return {
    blocked: true,
    inBlackout: true,
    symbol: cleanSymbol,
    currencies,
    event: blocking,
    startsAtMs: blocking.timeMs - windowMs,
    endsAtMs: blocking.timeMs + windowMs,
    reason:
      `high-impact ${blocking.currency} event "${blocking.title}" at ${new Date(blocking.timeMs).toISOString()} ` +
      `is within the ${mins}-minute blackout`,
  };
}

export function isInBlackout(
  symbol: string,
  events: CalendarEvent[],
  now: Date | number,
  mins: number = DEFAULT_BLACKOUT_MINUTES,
): boolean {
  return blackoutFor(symbol, events, now, mins).blocked;
}

/**
 * Start (epoch ms) of the current-or-next high-impact blackout for the pair,
 * or null if none is current/upcoming. When already inside a blackout this
 * returns that blackout's start (in the past), so feeding it to
 * mandate.computePendingExpiry correctly yields "do not place".
 */
export function nextBlackoutStart(
  symbol: string,
  events: CalendarEvent[],
  now: Date | number,
  mins: number = DEFAULT_BLACKOUT_MINUTES,
): number | null {
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const windowMs = Math.max(0, mins) * MINUTE_MS;
  let earliest: number | null = null;
  for (const event of relevantHighImpact(symbol, events)) {
    const start = event.timeMs - windowMs;
    const end = event.timeMs + windowMs;
    if (end < nowMs) continue; // blackout already over
    if (earliest === null || start < earliest) earliest = start;
  }
  return earliest;
}

// ---------------------------------------------------------------------------
// Surprise bias: rate decisions, CPI, labour (NFP / unemployment / claims)
// ---------------------------------------------------------------------------

export type BiasCategory = 'rate' | 'cpi' | 'nfp' | 'unemployment' | 'claims';

interface CategoryRule {
  category: BiasCategory;
  /** +1: actual above forecast strengthens the currency; -1: weakens it. */
  direction: 1 | -1;
  weight: number;
  halfLifeDays: number;
  /** Surprise size (in the event's units) that counts as a full-strength shock. */
  scale: (reference: number) => number;
  patterns: RegExp[];
}

const CATEGORY_RULES: CategoryRule[] = [
  {
    category: 'unemployment',
    direction: -1, // higher unemployment than forecast weakens the currency
    weight: 0.7,
    halfLifeDays: 7,
    scale: () => 0.2,
    patterns: [/unemployment/i],
  },
  {
    category: 'claims',
    direction: -1, // more jobless claims than forecast weakens the currency
    weight: 0.4,
    halfLifeDays: 5,
    scale: (ref) => (Math.abs(ref) >= 10_000 ? 30_000 : 30),
    patterns: [/jobless claims/i, /initial claims/i, /continuing claims/i],
  },
  {
    category: 'nfp',
    direction: 1,
    weight: 0.9,
    halfLifeDays: 7,
    // NFP may be reported in thousands (180) or persons (180000).
    scale: (ref) => (Math.abs(ref) >= 10_000 ? 100_000 : 100),
    patterns: [/nonfarm/i, /non-farm/i, /payroll/i, /employment change/i, /jobs report/i],
  },
  {
    category: 'rate',
    direction: 1, // a higher-than-forecast policy rate is hawkish
    weight: 1.0,
    halfLifeDays: 14,
    scale: () => 0.25,
    patterns: [
      /interest rate/i,
      /policy rate/i,
      /bank rate/i,
      /federal funds/i,
      /rate decision/i,
      /cash rate/i,
      /overnight rate/i,
      /refinancing rate/i,
      /deposit facility/i,
      /\bfomc\b/i,
    ],
  },
  {
    category: 'cpi',
    direction: 1, // hotter inflation than forecast leans hawkish
    weight: 0.8,
    halfLifeDays: 10,
    scale: () => 0.2,
    patterns: [/\bcpi\b/i, /consumer price/i, /inflation/i, /\bppi\b/i, /producer price/i],
  },
];

export function classifyEventTitle(title: string): BiasCategory | null {
  for (const rule of CATEGORY_RULES) {
    if (rule.patterns.some((p) => p.test(title))) return rule.category;
  }
  return null;
}

export interface BiasContribution {
  eventId: string;
  title: string;
  category: BiasCategory;
  /** Signed, decayed contribution before the final tanh squash. */
  contribution: number;
  surprise: number;
  ageDays: number;
  decay: number;
}

export interface CurrencyBiasDetail {
  currency: string;
  /** -1 (weak) .. +1 (strong). */
  score: number;
  contributions: BiasContribution[];
}

const IMPACT_MULTIPLIER: Record<CalendarImpact, number> = { high: 1, medium: 0.5, low: 0.25 };

/**
 * Per-currency bias detail from released rate/CPI/labour surprises
 * (actual vs forecast, falling back to previous), each contribution squashed
 * with tanh, weighted by category/impact, and decayed by half-life.
 * Future events and events without an actual contribute nothing.
 */
export function currencyBiasDetails(
  events: CalendarEvent[],
  now: Date | number,
): Record<string, CurrencyBiasDetail> {
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const details: Record<string, CurrencyBiasDetail> = {};
  const ensure = (currency: string): CurrencyBiasDetail => {
    if (!details[currency]) details[currency] = { currency, score: 0, contributions: [] };
    return details[currency] as CurrencyBiasDetail;
  };
  for (const currency of MAJOR_CURRENCIES) ensure(currency);

  for (const event of events) {
    if (event.timeMs > nowMs) continue;
    const actual = parseCalendarNumber(event.actual);
    const reference = parseCalendarNumber(event.forecast) ?? parseCalendarNumber(event.previous);
    if (actual === null || reference === null) continue;
    const category = classifyEventTitle(event.title);
    if (!category) continue;
    const rule = CATEGORY_RULES.find((r) => r.category === category) as CategoryRule;
    const surprise = actual - reference;
    const ageDays = Math.max(0, (nowMs - event.timeMs) / DAY_MS);
    const decay = Math.pow(0.5, ageDays / rule.halfLifeDays);
    if (decay < 0.01) continue; // stale: no longer meaningful
    const contribution =
      rule.direction *
      Math.tanh(surprise / rule.scale(reference)) *
      rule.weight *
      (IMPACT_MULTIPLIER[event.impact] ?? 0.25) *
      decay;
    ensure(event.currency.toUpperCase()).contributions.push({
      eventId: event.id,
      title: event.title,
      category,
      contribution,
      surprise,
      ageDays,
      decay,
    });
  }

  for (const detail of Object.values(details)) {
    const sum = detail.contributions.reduce((acc, c) => acc + c.contribution, 0);
    detail.score = Math.max(-1, Math.min(1, Math.tanh(sum)));
  }
  return details;
}

/** Currency bias scores in [-1, 1]; all 8 majors present, 0 when no signal. */
export function currencyBias(events: CalendarEvent[], now: Date | number): Record<string, number> {
  const details = currencyBiasDetails(events, now);
  const scores: Record<string, number> = {};
  for (const [currency, detail] of Object.entries(details)) scores[currency] = detail.score;
  return scores;
}

/**
 * Pair bias in [-1, 1]: base-currency bias minus quote-currency bias.
 * Positive favours the base currency (long the pair), negative the quote.
 * Returns 0 for an unparsable symbol.
 */
export function pairBias(symbol: string, events: CalendarEvent[], now: Date | number): number {
  const currencies = symbolCurrencies(symbol);
  if (!currencies) return 0;
  const scores = currencyBias(events, now);
  const diff = (scores[currencies[0]] ?? 0) - (scores[currencies[1]] ?? 0);
  return Math.max(-1, Math.min(1, diff));
}

// ---------------------------------------------------------------------------
// Fundamental gate
// ---------------------------------------------------------------------------

export type GateSide = 'buy' | 'sell' | 'long' | 'short';

export interface FundamentalGateResult {
  decision: 'WAIT' | 'PASS';
  /** True only when not in a blackout. PASS is not permission to trade. */
  allowed: boolean;
  reasons: string[];
  /** Pair bias in [-1, 1]; positive favours long. Advisory only. */
  biasScore: number;
  /** Bias signed for the intended side: positive supports it. Null without a side. */
  alignedBiasScore: number | null;
  biasAlignment: 'supportive' | 'neutral' | 'opposing' | 'unknown';
  blackout: BlackoutStatus;
  nextBlackoutStartMs: number | null;
}

/**
 * WAIT inside a high-impact blackout; otherwise PASS with the bias score for
 * the strategy to weigh. An opposing bias is reported, not enforced here —
 * and a supportive bias never overrides mandate risk/window/blackout rules.
 */
export function fundamentalGate(
  symbol: string,
  events: CalendarEvent[],
  now: Date | number,
  side?: GateSide,
  blackoutMinutes: number = DEFAULT_BLACKOUT_MINUTES,
): FundamentalGateResult {
  const blackout = blackoutFor(symbol, events, now, blackoutMinutes);
  const biasScore = pairBias(symbol, events, now);
  const normalizedSide =
    side === 'buy' || side === 'long' ? 'buy' : side === 'sell' || side === 'short' ? 'sell' : null;
  const alignedBiasScore = normalizedSide
    ? normalizedSide === 'buy'
      ? biasScore
      : -biasScore
    : null;
  const biasAlignment: FundamentalGateResult['biasAlignment'] =
    alignedBiasScore === null
      ? 'unknown'
      : alignedBiasScore >= BIAS_ALIGNMENT_THRESHOLD
        ? 'supportive'
        : alignedBiasScore <= -BIAS_ALIGNMENT_THRESHOLD
          ? 'opposing'
          : 'neutral';

  const reasons: string[] = [];
  if (blackout.blocked) reasons.push(`WAIT: ${blackout.reason}`);
  if (biasAlignment === 'opposing') {
    reasons.push(
      `fundamental bias ${biasScore.toFixed(2)} opposes a ${normalizedSide} (advisory only; the strategy decides, risk rules unchanged)`,
    );
  } else if (biasAlignment === 'supportive') {
    reasons.push(
      `fundamental bias ${biasScore.toFixed(2)} supports a ${normalizedSide} (advisory only; it never overrides mandate risk, RR, window or blackout rules)`,
    );
  }

  return {
    decision: blackout.blocked ? 'WAIT' : 'PASS',
    allowed: !blackout.blocked,
    reasons,
    biasScore,
    alignedBiasScore,
    biasAlignment,
    blackout,
    nextBlackoutStartMs: nextBlackoutStart(symbol, events, now, blackoutMinutes),
  };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Builds one fixture event; override any field. */
export function makeFixtureEvent(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id: 'fixture-event',
    currency: 'USD',
    title: 'CPI m/m',
    impact: 'high',
    timeMs: Date.now(),
    forecast: null,
    previous: null,
    actual: null,
    ...overrides,
  };
}

/**
 * Deterministic fixture calendar anchored at `anchorMs`: an upcoming USD CPI
 * (blackout ahead), a just-released dovish EUR rate decision, a strong USD
 * NFP print yesterday, and lower-impact noise. For tests and demos only.
 */
export function buildFixtureEvents(anchorMs: number = Date.now()): CalendarEvent[] {
  const hour = 3_600_000;
  return [
    makeFixtureEvent({
      id: 'fixture-usd-nfp',
      currency: 'USD',
      title: 'Nonfarm Payrolls',
      impact: 'high',
      timeMs: anchorMs - 26 * hour,
      forecast: 180_000,
      previous: 160_000,
      actual: 250_000,
    }),
    makeFixtureEvent({
      id: 'fixture-eur-rate',
      currency: 'EUR',
      title: 'ECB Interest Rate Decision',
      impact: 'high',
      timeMs: anchorMs - 1 * hour,
      forecast: 3.25,
      previous: 3.25,
      actual: 3.0,
    }),
    makeFixtureEvent({
      id: 'fixture-usd-cpi',
      currency: 'USD',
      title: 'CPI m/m',
      impact: 'high',
      timeMs: anchorMs + 2 * hour,
      forecast: 0.3,
      previous: 0.2,
      actual: null,
    }),
    makeFixtureEvent({
      id: 'fixture-gbp-cpi',
      currency: 'GBP',
      title: 'CPI y/y',
      impact: 'medium',
      timeMs: anchorMs + 5 * hour,
      forecast: 2.1,
      previous: 2.2,
      actual: null,
    }),
    makeFixtureEvent({
      id: 'fixture-jpy-unemployment',
      currency: 'JPY',
      title: 'Unemployment Rate',
      impact: 'low',
      timeMs: anchorMs + 8 * hour,
      forecast: 2.5,
      previous: 2.5,
      actual: null,
    }),
  ].sort(byTime);
}
