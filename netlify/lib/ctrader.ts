import WebSocket from 'ws';
import type { BrokerEnvironment, Timeframe, TradeSide } from '../../types/trading';
import type { Bar } from './bars';
import { SpotCollector } from '../../lib/spread';

/**
 * Minimal cTrader Open API client using the JSON-over-WebSocket interface
 * (no Protobuf toolchain needed, which keeps the serverless bundle small).
 * Messages look like: { clientMsgId, payloadType, payload }.
 */

const ENDPOINTS: Record<BrokerEnvironment, string> = {
  demo: 'wss://demo.ctraderapi.com:5036',
  live: 'wss://live.ctraderapi.com:5036',
};

export const PAYLOAD = {
  ERROR_RES: 50,
  HEARTBEAT: 51,
  APP_AUTH_REQ: 2100,
  APP_AUTH_RES: 2101,
  ACCOUNT_AUTH_REQ: 2102,
  ACCOUNT_AUTH_RES: 2103,
  NEW_ORDER_REQ: 2106,
  CANCEL_ORDER_REQ: 2108,
  AMEND_ORDER_REQ: 2109,
  AMEND_POSITION_REQ: 2110,
  CLOSE_POSITION_REQ: 2111,
  SYMBOLS_LIST_REQ: 2114,
  SYMBOLS_LIST_RES: 2115,
  SYMBOL_BY_ID_REQ: 2116,
  SYMBOL_BY_ID_RES: 2117,
  RECONCILE_REQ: 2124,
  RECONCILE_RES: 2125,
  EXECUTION_EVENT: 2126,
  ORDER_ERROR_EVENT: 2132,
  DEAL_LIST_REQ: 2133,
  DEAL_LIST_RES: 2134,
  ASSET_LIST_REQ: 2112,
  ASSET_LIST_RES: 2113,
  TRADER_REQ: 2121,
  TRADER_RES: 2122,
  ACCOUNT_LIST_REQ: 2149,
  ACCOUNT_LIST_RES: 2150,
  UNREALIZED_PNL_REQ: 2187,
  UNREALIZED_PNL_RES: 2188,
  TRENDBARS_REQ: 2137,
  TRENDBARS_RES: 2138,
  OA_ERROR_RES: 2142,
  SUBSCRIBE_SPOTS_REQ: 2127,
  SUBSCRIBE_SPOTS_RES: 2128,
  UNSUBSCRIBE_SPOTS_REQ: 2129,
  UNSUBSCRIBE_SPOTS_RES: 2130,
  SPOT_EVENT: 2131,
} as const;

/** ProtoOATrendbarPeriod values for the timeframes this app supports. */
export const BAR_PERIOD: Record<Timeframe, number> = { M1: 1, M5: 5, M15: 7, M30: 8, H1: 9, H4: 10, D1: 12 };

const ERROR_PAYLOADS: ReadonlySet<number> = new Set([
  PAYLOAD.ERROR_RES,
  PAYLOAD.OA_ERROR_RES,
  PAYLOAD.ORDER_ERROR_EVENT,
]);

/**
 * ProtoOA enum values, verified against the cTrader Open API model-messages docs:
 * ProtoOAPayloadType NewOrder 2106, CancelOrder 2108, AmendOrder 2109,
 * AmendPositionSLTP 2110, ClosePosition 2111 (see PAYLOAD above);
 * ProtoOAExecutionType ORDER_ACCEPTED 2, ORDER_FILLED 3, ORDER_REPLACED 4,
 * ORDER_CANCELLED 5, ORDER_EXPIRED 6, ORDER_REJECTED 7, ORDER_CANCEL_REJECTED 8,
 * ORDER_PARTIAL_FILL 11; ProtoOAOrderType MARKET 1, LIMIT 2;
 * ProtoOATimeInForce GOOD_TILL_DATE 1, GOOD_TILL_CANCEL 2;
 * ProtoOAOrderStatus ACCEPTED 1, FILLED 2, REJECTED 3, EXPIRED 4, CANCELLED 5.
 * Still verify on demo before live use: JSON encoding and broker behaviour can vary.
 */
export const EXECUTION_TYPE = {
  ORDER_ACCEPTED: 2,
  ORDER_FILLED: 3,
  ORDER_REPLACED: 4,
  ORDER_CANCELLED: 5,
  ORDER_EXPIRED: 6,
  ORDER_REJECTED: 7,
  ORDER_CANCEL_REJECTED: 8,
  ORDER_PARTIAL_FILL: 11,
} as const;

const EXECUTION = {
  ACCEPTED: EXECUTION_TYPE.ORDER_ACCEPTED,
  FILLED: EXECUTION_TYPE.ORDER_FILLED,
  CANCELLED: EXECUTION_TYPE.ORDER_CANCELLED,
  EXPIRED: EXECUTION_TYPE.ORDER_EXPIRED,
  REJECTED: EXECUTION_TYPE.ORDER_REJECTED,
  CANCEL_REJECTED: EXECUTION_TYPE.ORDER_CANCEL_REJECTED,
  PARTIAL_FILL: EXECUTION_TYPE.ORDER_PARTIAL_FILL,
} as const;

export const ORDER_TYPE = { MARKET: 1, LIMIT: 2 } as const;
const ORDER_TYPE_MARKET = ORDER_TYPE.MARKET;
const ORDER_TYPE_LIMIT = ORDER_TYPE.LIMIT;
const TIME_IN_FORCE_GOOD_TILL_DATE = 1;
const ORDER_STATUS_ACCEPTED = 1;

const TRADE_SIDE = { BUY: 1, SELL: 2 } as const;

const REQUEST_TIMEOUT_MS = 8_000;
const HEARTBEAT_INTERVAL_MS = 10_000;

type Payload = Record<string, unknown>;

interface WireMessage {
  clientMsgId?: string;
  payloadType: number;
  payload?: Payload;
}

interface Pending {
  resolve: (msg: WireMessage) => void;
  reject: (err: Error) => void;
  isFinal: (msg: WireMessage) => boolean;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * 'uncertain' means an order request may have reached the broker but no definitive
 * outcome was seen (timeout/disconnect after send, or a reused clientOrderId).
 * Never blindly retry an uncertain intent: reconcileIntent() first.
 */
export type CTraderErrorKind = 'rejected' | 'api' | 'timeout' | 'connection' | 'uncertain';

export class CTraderError extends Error {
  constructor(
    message: string,
    public readonly kind: CTraderErrorKind = 'api',
  ) {
    super(message);
    this.name = 'CTraderError';
  }
}

export interface ConnectOptions {
  environment: BrokerEnvironment;
  clientId: string;
  clientSecret: string;
  accessToken: string;
  /** ctidTraderAccountId (NOT the trading login number). */
  accountId: number;
  /** Epoch ms after which no further requests are attempted. */
  deadlineAt: number;
}

export interface SymbolSpec {
  symbolId: number;
  pipPosition: number;
  /** Volumes are in 1/100 of a unit (cTrader "cents"). */
  minVolume: number;
  maxVolume: number;
  stepVolume: number;
}

export type OrderResultStatus =
  | 'accepted'
  | 'filled'
  | 'partially_filled'
  | 'rejected'
  | 'cancelled'
  | 'expired'
  | 'closed';

export interface OrderResult {
  orderId: string | null;
  positionId: string | null;
  fillPrice: number | null;
  raw: unknown;
  /** Execution outcome. Additive field; older callers can ignore it. */
  status?: OrderResultStatus;
  clientOrderId?: string | null;
}

export interface PlaceMarketOrderParams {
  symbol: SymbolSpec;
  side: TradeSide;
  volumeUnits: number;
  stopLossPips: number;
  takeProfitPips: number;
  label: string;
  comment: string;
  /**
   * Idempotency key (max 50 chars, sent as ProtoOA clientOrderId and embedded
   * in the order comment). Reusing it on this client returns the existing
   * outcome instead of sending a second order. Strongly recommended.
   */
  clientOrderId?: string;
}

export interface PlaceLimitOrderParams {
  symbol: SymbolSpec;
  side: TradeSide;
  volumeUnits: number;
  /** Absolute limit price. */
  limitPrice: number;
  /** Absolute stop-loss price (required: pending orders always carry SL/TP). */
  stopLoss: number;
  /** Absolute take-profit price (required). */
  takeProfit: number;
  /** Epoch ms expiry. Required: sent as GOOD_TILL_DATE; never place GTC pendings. */
  expirationTimestamp: number;
  label?: string;
  comment?: string;
  /** Idempotency key; see PlaceMarketOrderParams.clientOrderId. */
  clientOrderId?: string;
}

/** A pending (working) order from ProtoOAReconcileRes.order. */
export interface PendingOrder {
  orderId: string;
  symbolId: number | null;
  side: TradeSide | null;
  volumeUnits: number;
  executedVolumeUnits: number;
  /** ProtoOAOrderType (LIMIT = 2). */
  orderType: number | null;
  /** ProtoOAOrderStatus (ACCEPTED = 1 for working orders). */
  orderStatus: number | null;
  limitPrice: number | null;
  stopPrice: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  expirationTimestamp: number | null;
  timeInForce: number | null;
  clientOrderId: string | null;
  label: string | null;
  comment: string | null;
  openedAt: number | null;
  raw: unknown;
}

export type IntentStatus = 'in_flight' | 'completed' | 'rejected' | 'uncertain';

export interface IntentSnapshot {
  clientOrderId: string;
  status: IntentStatus;
  orderId: string | null;
  positionId: string | null;
  resultStatus: OrderResultStatus | null;
  createdAt: number;
  updatedAt: number;
}

export interface IntentReconciliation {
  clientOrderId: string;
  found: boolean;
  /** Where the intent was found, or 'not_found' in current pending orders/positions. */
  status: 'pending' | 'open_position' | 'not_found';
  pendingOrder: PendingOrder | null;
  position: OpenPosition | null;
  /** In-memory registry state for this clientOrderId, if any. */
  registryStatus: IntentStatus | null;
}

export interface ClosingDeal {
  positionId: string;
  symbolId: number | null;
  /** Side of the original position (the closing deal itself is the opposite side). */
  side: TradeSide | null;
  volumeUnits: number;
  entryPrice: number | null;
  executionPrice: number | null;
  executionTimestamp: number | null;
  /** Net of swap and commission, in account currency. */
  pnl: number;
}

export interface BrokerAccount {
  accountId: number;
  isLive: boolean;
  login: number | null;
  broker: string | null;
}

export interface TraderInfo {
  balance: number;
  depositAssetId: number | null;
  leverage: number | null;
  login: number | null;
  broker: string | null;
}

export interface OpenPosition {
  positionId: string;
  symbolId: number | null;
  side: TradeSide | null;
  volumeUnits: number;
  entryPrice: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  swap: number;
  commission: number;
  usedMargin: number;
  openedAt: number | null;
  label: string | null;
  comment: string | null;
}

const num = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
};
const rec = (v: unknown): Payload => (v && typeof v === 'object' ? (v as Payload) : {});
const arr = (v: unknown): Payload[] => (Array.isArray(v) ? (v as Payload[]) : []);
const str = (v: unknown): string | null => {
  const n = num(v);
  return n === null ? null : String(n);
};
const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** Enum fields arrive as numbers in JSON mode, but tolerate numeric/enum-name strings. */
const enumNum = (v: unknown, names: Record<string, number>): number | null => {
  const n = num(v);
  if (n !== null) return n;
  return typeof v === 'string' && v in names ? names[v] : null;
};
const executionTypeOf = (payload: Payload): number | null =>
  enumNum(payload.executionType, {
    ORDER_ACCEPTED: EXECUTION.ACCEPTED,
    ORDER_FILLED: EXECUTION.FILLED,
    ORDER_CANCELLED: EXECUTION.CANCELLED,
    ORDER_EXPIRED: EXECUTION.EXPIRED,
    ORDER_REJECTED: EXECUTION.REJECTED,
    ORDER_CANCEL_REJECTED: EXECUTION.CANCEL_REJECTED,
    ORDER_PARTIAL_FILL: EXECUTION.PARTIAL_FILL,
  });
const sideOf = (v: unknown): TradeSide | null => {
  const n = enumNum(v, { BUY: 1, SELL: 2 });
  return n === 1 ? 'BUY' : n === 2 ? 'SELL' : null;
};

/** FNV-1a hash, used only as an intent fingerprint (not for security). */
const hashIntent = (value: string): string => {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
};

/**
 * Marker embedded in the order comment so reconcileIntent can find the intent
 * in pending orders/positions even if the broker does not echo clientOrderId.
 * The marker is kept at the end so truncation can never cut it off.
 */
const intentMarker = (clientOrderId: string): string => `cid:${clientOrderId}`;
const withIntentMarker = (comment: string, clientOrderId?: string): string => {
  if (!clientOrderId) return comment.slice(0, 500);
  const marker = intentMarker(clientOrderId);
  const base = comment.slice(0, Math.max(0, 500 - marker.length - 1)).trimEnd();
  return base ? `${base} ${marker}` : marker;
};
const matchesIntent = (
  clientOrderId: string,
  fields: { clientOrderId?: string | null; label?: string | null; comment?: string | null },
): boolean =>
  fields.clientOrderId === clientOrderId ||
  fields.label === clientOrderId ||
  fields.comment === clientOrderId ||
  (fields.comment?.includes(intentMarker(clientOrderId)) ?? false) ||
  (fields.label?.includes(intentMarker(clientOrderId)) ?? false);

const validateClientOrderId = (clientOrderId?: string): string | undefined => {
  if (clientOrderId === undefined) return undefined;
  const trimmed = clientOrderId.trim();
  if (trimmed === '' || trimmed.length > 50 || /\s/.test(trimmed)) {
    throw new CTraderError('clientOrderId must be 1-50 chars with no whitespace', 'rejected');
  }
  return trimmed;
};

/** Volume in protocol cents, rounded down to the symbol step, with min/max checks. */
const normalizeVolume = (symbol: SymbolSpec, volumeUnits: number): number => {
  if (!Number.isFinite(volumeUnits) || volumeUnits <= 0) {
    throw new CTraderError(`Volume ${volumeUnits} units must be positive`, 'rejected');
  }
  const rawVolume = Math.round(volumeUnits * 100);
  const volume = Math.floor(rawVolume / symbol.stepVolume) * symbol.stepVolume;
  if (volume < symbol.minVolume) {
    throw new CTraderError(
      `Volume ${volumeUnits} units is below the symbol minimum (${symbol.minVolume / 100} units)`,
      'rejected',
    );
  }
  if (volume > symbol.maxVolume) {
    throw new CTraderError(`Volume exceeds the symbol maximum (${symbol.maxVolume / 100} units)`, 'rejected');
  }
  return volume;
};

interface IntentRecord {
  clientOrderId: string;
  /** Hash of the order label; part of the fingerprint checked on clientOrderId reuse. */
  labelHash: string;
  /** Hash of label + order parameters. Same clientOrderId, different fingerprint = conflict. */
  fingerprint: string;
  status: IntentStatus;
  promise: Promise<OrderResult> | null;
  result: OrderResult | null;
  error: Error | null;
  createdAt: number;
  updatedAt: number;
}

export class CTraderClient {
  private readonly pending = new Map<string, Pending>();
  private readonly heartbeat: ReturnType<typeof setInterval>;
  private seq = 0;
  /** Receives live quote pushes (they carry no clientMsgId) while a spread sample is running. */
  private spotCollector: SpotCollector | null = null;
  /**
   * In-memory idempotency registry, keyed by clientOrderId (each record also
   * stores a label hash + full intent fingerprint). Scope is this client
   * instance/process only: serverless invocations and reconnects start empty,
   * so durable dedupe across invocations needs a journal + reconcileIntent().
   * cTrader itself does not dedupe clientOrderId; a resend is a new order.
   */
  private readonly intents = new Map<string, IntentRecord>();

  private constructor(
    private readonly ws: WebSocket,
    private readonly accountId: number,
    private readonly deadlineAt: number,
  ) {
    ws.on('message', (data) => this.handleMessage(data.toString()));
    ws.on('close', () => this.rejectAll(new CTraderError('Connection closed', 'connection')));
    ws.on('error', (err) => this.rejectAll(new CTraderError(`Socket error: ${err.message}`, 'connection')));

    this.heartbeat = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ payloadType: PAYLOAD.HEARTBEAT, payload: {} }));
      }
    }, HEARTBEAT_INTERVAL_MS);
    this.heartbeat.unref();
  }

  private static async open(
    environment: BrokerEnvironment,
    accountId: number,
    deadlineAt: number,
  ): Promise<CTraderClient> {
    const ws = new WebSocket(ENDPOINTS[environment], { handshakeTimeout: 8_000 });

    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', (err) => reject(new CTraderError(`Connect failed: ${err.message}`, 'connection')));
    });

    return new CTraderClient(ws, accountId, deadlineAt);
  }

  /** App-level auth only (no trading account), e.g. to list the accounts behind an access token. */
  static async connectAppOnly(opts: {
    environment: BrokerEnvironment;
    clientId: string;
    clientSecret: string;
    deadlineAt: number;
  }): Promise<CTraderClient> {
    const client = await CTraderClient.open(opts.environment, 0, opts.deadlineAt);
    try {
      await client.call(PAYLOAD.APP_AUTH_REQ, PAYLOAD.APP_AUTH_RES, {
        clientId: opts.clientId,
        clientSecret: opts.clientSecret,
      });
      return client;
    } catch (err) {
      client.close();
      throw err;
    }
  }

  static async connect(opts: ConnectOptions): Promise<CTraderClient> {
    const client = await CTraderClient.open(opts.environment, opts.accountId, opts.deadlineAt);
    try {
      await client.call(PAYLOAD.APP_AUTH_REQ, PAYLOAD.APP_AUTH_RES, {
        clientId: opts.clientId,
        clientSecret: opts.clientSecret,
      });
      await client.call(PAYLOAD.ACCOUNT_AUTH_REQ, PAYLOAD.ACCOUNT_AUTH_RES, {
        ctidTraderAccountId: opts.accountId,
        accessToken: opts.accessToken,
      });
      return client;
    } catch (err) {
      client.close();
      throw err;
    }
  }

  close(): void {
    clearInterval(this.heartbeat);
    this.rejectAll(new CTraderError('Client closed', 'connection'));
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.close();
    }
  }

  // ------------------------------------------------------------------
  // Public API
  // ------------------------------------------------------------------

  /** Map of UPPERCASE symbol name -> symbolId. */
  async listSymbols(): Promise<Map<string, number>> {
    const res = await this.call(PAYLOAD.SYMBOLS_LIST_REQ, PAYLOAD.SYMBOLS_LIST_RES, {
      ctidTraderAccountId: this.accountId,
    });
    const map = new Map<string, number>();
    for (const s of arr(res.symbol)) {
      const id = num(s.symbolId);
      if (id !== null && typeof s.symbolName === 'string') map.set(s.symbolName.toUpperCase(), id);
    }
    return map;
  }

  async getSymbolSpec(symbolId: number): Promise<SymbolSpec> {
    const res = await this.call(PAYLOAD.SYMBOL_BY_ID_REQ, PAYLOAD.SYMBOL_BY_ID_RES, {
      ctidTraderAccountId: this.accountId,
      symbolId: [symbolId],
    });
    const s = arr(res.symbol)[0];
    const pipPosition = num(s?.pipPosition);
    const minVolume = num(s?.minVolume);
    const maxVolume = num(s?.maxVolume);
    const stepVolume = num(s?.stepVolume);
    if (pipPosition === null || minVolume === null || maxVolume === null || stepVolume === null) {
      throw new CTraderError(`Incomplete symbol spec for symbolId ${symbolId}`);
    }
    return { symbolId, pipPosition, minVolume, maxVolume, stepVolume };
  }

  /**
   * Listens to live quotes for `windowMs` and returns every bid/ask spread seen, in PRICE units, per symbolId.
   * Used by the spread sampler: the spread you actually pay on this account, measured instead of guessed.
   */
  async sampleSpreads(symbolIds: number[], windowMs: number): Promise<Map<number, number[]>> {
    const collector = new SpotCollector();
    this.spotCollector = collector;
    try {
      await this.call(PAYLOAD.SUBSCRIBE_SPOTS_REQ, PAYLOAD.SUBSCRIBE_SPOTS_RES, {
        ctidTraderAccountId: this.accountId,
        symbolId: symbolIds,
      });
      const wait = Math.max(0, Math.min(windowMs, this.deadlineAt - Date.now()));
      await new Promise<void>((resolve) => setTimeout(resolve, wait));
      await this.call(PAYLOAD.UNSUBSCRIBE_SPOTS_REQ, PAYLOAD.UNSUBSCRIBE_SPOTS_RES, {
        ctidTraderAccountId: this.accountId,
        symbolId: symbolIds,
      }).catch(() => undefined); // best effort: closing the socket ends the subscription anyway
    } finally {
      this.spotCollector = null;
    }
    return collector.results();
  }

  private reconcileRaw(): Promise<Payload> {
    return this.call(PAYLOAD.RECONCILE_REQ, PAYLOAD.RECONCILE_RES, {
      ctidTraderAccountId: this.accountId,
    });
  }

  private parsePosition(p: Payload): OpenPosition | null {
    const positionId = str(p.positionId);
    if (!positionId) return null;
    const trade = rec(p.tradeData);
    const scale = 10 ** (num(p.moneyDigits) ?? 2);
    return {
      positionId,
      symbolId: num(trade.symbolId),
      side: sideOf(trade.tradeSide),
      volumeUnits: (num(trade.volume) ?? 0) / 100,
      entryPrice: num(p.price),
      stopLoss: num(p.stopLoss),
      takeProfit: num(p.takeProfit),
      swap: (num(p.swap) ?? 0) / scale,
      commission: (num(p.commission) ?? 0) / scale,
      usedMargin: (num(p.usedMargin) ?? 0) / scale,
      openedAt: num(trade.openTimestamp),
      label: text(trade.label),
      comment: text(trade.comment),
    };
  }

  private parsePendingOrder(o: Payload): PendingOrder | null {
    const orderId = str(o.orderId);
    if (!orderId) return null;
    const trade = rec(o.tradeData);
    return {
      orderId,
      symbolId: num(trade.symbolId),
      side: sideOf(trade.tradeSide),
      volumeUnits: (num(trade.volume) ?? 0) / 100,
      executedVolumeUnits: (num(o.executedVolume) ?? 0) / 100,
      orderType: enumNum(o.orderType, { MARKET: ORDER_TYPE.MARKET, LIMIT: ORDER_TYPE.LIMIT }),
      orderStatus: enumNum(o.orderStatus, { ORDER_STATUS_ACCEPTED: ORDER_STATUS_ACCEPTED }),
      limitPrice: num(o.limitPrice),
      stopPrice: num(o.stopPrice),
      stopLoss: num(o.stopLoss),
      takeProfit: num(o.takeProfit),
      expirationTimestamp: num(o.expirationTimestamp),
      timeInForce: enumNum(o.timeInForce, { GOOD_TILL_DATE: TIME_IN_FORCE_GOOD_TILL_DATE }),
      clientOrderId: text(o.clientOrderId),
      label: text(trade.label),
      comment: text(trade.comment),
      openedAt: num(trade.openTimestamp),
      raw: o,
    };
  }

  /** Position IDs currently open on the account. */
  async getOpenPositionIds(): Promise<Set<string>> {
    const res = await this.reconcileRaw();
    const ids = new Set<string>();
    for (const p of arr(res.position)) {
      const id = str(p.positionId);
      if (id) ids.add(id);
    }
    return ids;
  }

  /** Working pending orders from reconcile (res.order), accepted status only. */
  async getPendingOrders(): Promise<PendingOrder[]> {
    const res = await this.reconcileRaw();
    return arr(res.order).flatMap((o) => {
      const order = this.parsePendingOrder(o);
      if (!order) return [];
      if (order.orderStatus !== null && order.orderStatus !== ORDER_STATUS_ACCEPTED) return [];
      return [order];
    });
  }

  /** In-memory intent state for a clientOrderId on this client, if recorded. */
  inspectIntent(clientOrderId: string): IntentSnapshot | null {
    const record = this.intents.get(clientOrderId);
    if (!record) return null;
    return {
      clientOrderId: record.clientOrderId,
      status: record.status,
      orderId: record.result?.orderId ?? null,
      positionId: record.result?.positionId ?? null,
      resultStatus: record.result?.status ?? null,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  /**
   * Searches current pending orders and open positions for an intent by
   * clientOrderId field, or by the cid marker embedded in label/comment.
   * Use after an 'uncertain' outcome (or on a fresh client) before any retry.
   * A found intent is recorded in the registry so place* with the same
   * clientOrderId returns it instead of resending. 'not_found' does NOT prove
   * the order never existed (it may have filled and closed, expired, or been
   * rejected): check order/deal history before reusing the clientOrderId.
   */
  async reconcileIntent(clientOrderId: string): Promise<IntentReconciliation> {
    const cid = validateClientOrderId(clientOrderId);
    if (!cid) throw new CTraderError('clientOrderId is required', 'rejected');
    const res = await this.reconcileRaw();
    const pendingOrder =
      arr(res.order)
        .map((o) => this.parsePendingOrder(o))
        .find((o): o is PendingOrder => o !== null && matchesIntent(cid, o)) ?? null;
    const position =
      arr(res.position)
        .map((p) => this.parsePosition(p))
        .find((p): p is OpenPosition => p !== null && matchesIntent(cid, p)) ?? null;

    const existing = this.intents.get(cid);
    if (pendingOrder || position) {
      const result: OrderResult = pendingOrder
        ? {
            orderId: pendingOrder.orderId,
            positionId: null,
            fillPrice: null,
            raw: pendingOrder.raw,
            status: 'accepted',
            clientOrderId: cid,
          }
        : {
            orderId: null,
            positionId: position?.positionId ?? null,
            fillPrice: position?.entryPrice ?? null,
            raw: position,
            status: 'filled',
            clientOrderId: cid,
          };
      const now = Date.now();
      this.intents.set(cid, {
        clientOrderId: cid,
        labelHash: existing?.labelHash ?? hashIntent(pendingOrder?.label ?? position?.label ?? ''),
        fingerprint: existing?.fingerprint ?? '',
        status: 'completed',
        promise: Promise.resolve(result),
        result,
        error: null,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });
    }

    return {
      clientOrderId: cid,
      found: pendingOrder !== null || position !== null,
      status: pendingOrder ? 'pending' : position ? 'open_position' : 'not_found',
      pendingOrder,
      position,
      registryStatus: this.intents.get(cid)?.status ?? null,
    };
  }

  /** Deals that closed a position within the window (max window: 1 week). */
  async getClosingDeals(fromTimestamp: number, toTimestamp: number): Promise<ClosingDeal[]> {
    const res = await this.call(PAYLOAD.DEAL_LIST_REQ, PAYLOAD.DEAL_LIST_RES, {
      ctidTraderAccountId: this.accountId,
      fromTimestamp,
      toTimestamp,
      maxRows: 1000,
    });
    const deals: ClosingDeal[] = [];
    for (const d of arr(res.deal)) {
      const detail = rec(d.closePositionDetail);
      const positionId = str(d.positionId);
      const gross = num(detail.grossProfit);
      if (!positionId || gross === null) continue;
      const moneyDigits = num(detail.moneyDigits) ?? 2;
      const net = gross + (num(detail.swap) ?? 0) + (num(detail.commission) ?? 0);
      const closeSide = num(d.tradeSide);
      deals.push({
        positionId,
        symbolId: num(d.symbolId),
        side: closeSide === 1 ? 'SELL' : closeSide === 2 ? 'BUY' : null,
        volumeUnits: (num(d.filledVolume) ?? num(d.volume) ?? 0) / 100,
        entryPrice: num(detail.entryPrice),
        executionPrice: num(d.executionPrice),
        executionTimestamp: num(d.executionTimestamp),
        pnl: net / 10 ** moneyDigits,
      });
    }
    return deals;
  }

  /** Trading accounts (demo and live) the access token is allowed to use. Needs app auth only. */
  async listAccountsByToken(accessToken: string): Promise<BrokerAccount[]> {
    const res = await this.call(PAYLOAD.ACCOUNT_LIST_REQ, PAYLOAD.ACCOUNT_LIST_RES, { accessToken });
    return arr(res.ctidTraderAccount).flatMap((a) => {
      const accountId = num(a.ctidTraderAccountId);
      if (accountId === null) return [];
      return [
        {
          accountId,
          isLive: a.isLive === true,
          login: num(a.traderLogin),
          broker: typeof a.brokerTitleShort === 'string' ? a.brokerTitleShort : null,
        },
      ];
    });
  }

  async getTrader(): Promise<TraderInfo> {
    const res = await this.call(PAYLOAD.TRADER_REQ, PAYLOAD.TRADER_RES, { ctidTraderAccountId: this.accountId });
    const t = rec(res.trader);
    const rawBalance = num(t.balance);
    if (rawBalance === null) throw new CTraderError('Trader info is missing the balance');
    const moneyDigits = num(t.moneyDigits) ?? 2;
    const leverageCents = num(t.leverageInCents);
    return {
      balance: rawBalance / 10 ** moneyDigits,
      depositAssetId: num(t.depositAssetId),
      leverage: leverageCents === null ? null : leverageCents / 100,
      login: num(t.traderLogin),
      broker: typeof t.brokerName === 'string' ? t.brokerName : null,
    };
  }

  /** assetId -> asset name (e.g. 5 -> "USD"). */
  async getAssetNames(): Promise<Map<number, string>> {
    const res = await this.call(PAYLOAD.ASSET_LIST_REQ, PAYLOAD.ASSET_LIST_RES, {
      ctidTraderAccountId: this.accountId,
    });
    const map = new Map<number, string>();
    for (const a of arr(res.asset)) {
      const id = num(a.assetId);
      if (id !== null && typeof a.name === 'string') map.set(id, a.name);
    }
    return map;
  }

  async getOpenPositions(): Promise<OpenPosition[]> {
    const res = await this.reconcileRaw();
    return arr(res.position).flatMap((p) => {
      const position = this.parsePosition(p);
      return position ? [position] : [];
    });
  }

  /** positionId -> net unrealised PnL in account currency. */
  async getUnrealizedPnl(): Promise<Map<string, number>> {
    const res = await this.call(PAYLOAD.UNREALIZED_PNL_REQ, PAYLOAD.UNREALIZED_PNL_RES, {
      ctidTraderAccountId: this.accountId,
    });
    const scale = 10 ** (num(res.moneyDigits) ?? 2);
    const map = new Map<string, number>();
    for (const p of arr(res.positionUnrealizedPnL)) {
      const id = str(p.positionId);
      const v = num(p.netUnrealizedPnL);
      if (id && v !== null) map.set(id, v / scale);
    }
    return map;
  }

  /**
   * Changes the stop loss / take profit of an open position (absolute prices). Both are always sent, because an
   * omitted field may be cleared by the broker. Resolves once cTrader confirms the change.
   */
  async amendPositionStops(positionId: string, stopLoss: number | null, takeProfit: number | null): Promise<void> {
    await this.request(
      PAYLOAD.AMEND_POSITION_REQ,
      {
        ctidTraderAccountId: this.accountId,
        positionId: Number(positionId),
        ...(stopLoss !== null ? { stopLoss } : {}),
        ...(takeProfit !== null ? { takeProfit } : {}),
      },
      (m) => m.payloadType === PAYLOAD.EXECUTION_EVENT,
    );
  }

  /** Historical candles (bid prices), oldest first. May include the still-forming candle. */
  async getTrendbars(symbolId: number, period: number, fromTimestamp: number, toTimestamp: number): Promise<Bar[]> {
    const res = await this.call(PAYLOAD.TRENDBARS_REQ, PAYLOAD.TRENDBARS_RES, {
      ctidTraderAccountId: this.accountId,
      symbolId,
      period,
      fromTimestamp: Math.floor(fromTimestamp),
      toTimestamp: Math.floor(toTimestamp),
    });
    const bars: Bar[] = [];
    for (const b of arr(res.trendbar)) {
      const low = num(b.low);
      const minutes = num(b.utcTimestampInMinutes);
      if (low === null || minutes === null) continue;
      // Prices are integers in 1/100000 of a price unit; open/high/close are deltas from the low.
      bars.push({
        time: minutes * 60_000,
        open: (low + (num(b.deltaOpen) ?? 0)) / 100_000,
        high: (low + (num(b.deltaHigh) ?? 0)) / 100_000,
        low: low / 100_000,
        close: (low + (num(b.deltaClose) ?? 0)) / 100_000,
      });
    }
    return bars.sort((a, b) => a.time - b.time);
  }

  /**
   * Runs an order placement under the idempotency registry when a
   * clientOrderId is supplied. Dedupe semantics:
   *  - same clientOrderId + same intent fingerprint, in flight: returns the
   *    existing in-flight promise (no second send);
   *  - completed: returns the existing result; rejected: rethrows the
   *    existing rejection;
   *  - uncertain (timeout/disconnect after send): throws CTraderError kind
   *    'uncertain' — reconcileIntent() before any retry, never resend blind;
   *  - same clientOrderId, different fingerprint: throws 'uncertain' conflict.
   * Validation must happen before this is called, so errors here are post-send.
   */
  private runIntent(
    clientOrderId: string | undefined,
    label: string,
    fingerprintParts: unknown[],
    send: () => Promise<OrderResult>,
  ): Promise<OrderResult> {
    if (!clientOrderId) return send();

    const fingerprint = hashIntent(JSON.stringify(fingerprintParts));
    const existing = this.intents.get(clientOrderId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return Promise.reject(
          new CTraderError(
            `clientOrderId ${clientOrderId} was already used for a different order intent; refusing to resend`,
            'uncertain',
          ),
        );
      }
      if (existing.status === 'completed' && existing.result) return Promise.resolve(existing.result);
      if (existing.status === 'rejected' && existing.error) return Promise.reject(existing.error);
      if (existing.status === 'uncertain') {
        return Promise.reject(
          new CTraderError(
            `Outcome of clientOrderId ${clientOrderId} is uncertain; call reconcileIntent() before retrying`,
            'uncertain',
          ),
        );
      }
      if (existing.promise) return existing.promise;
    }

    const now = Date.now();
    const record: IntentRecord = {
      clientOrderId,
      labelHash: hashIntent(label),
      fingerprint,
      status: 'in_flight',
      promise: null,
      result: null,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    this.intents.set(clientOrderId, record);

    const promise = (async (): Promise<OrderResult> => {
      try {
        const result = await send();
        record.status = 'completed';
        record.result = result;
        record.updatedAt = Date.now();
        return result;
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        record.updatedAt = Date.now();
        if (error instanceof CTraderError && error.message === 'Execution time budget exhausted') {
          // Nothing was sent; a later retry with the same clientOrderId is safe.
          this.intents.delete(clientOrderId);
          throw error;
        }
        if (error instanceof CTraderError && (error.kind === 'timeout' || error.kind === 'connection')) {
          record.status = 'uncertain';
          const uncertain = new CTraderError(
            `Outcome of clientOrderId ${clientOrderId} is uncertain (${error.message}); ` +
              'call reconcileIntent() before retrying, do not resend',
            'uncertain',
          );
          record.error = uncertain;
          throw uncertain;
        }
        record.status = 'rejected';
        record.error = error;
        throw error;
      }
    })();
    record.promise = promise;
    return promise;
  }

  private parseExecution(payload: Payload, status: OrderResultStatus, clientOrderId?: string): OrderResult {
    const position = rec(payload.position);
    const deal = rec(payload.deal);
    return {
      orderId: str(rec(payload.order).orderId),
      positionId: str(position.positionId) ?? str(deal.positionId),
      fillPrice: num(deal.executionPrice) ?? num(position.price) ?? num(rec(payload.order).executionPrice),
      raw: payload,
      status,
      clientOrderId: clientOrderId ?? text(payload.clientOrderId),
    };
  }

  /**
   * Places a MARKET order with relative SL/TP (in pips) and waits for the
   * fill or rejection. Relative SL/TP are only valid for market orders.
   * Backward compatible: clientOrderId is optional, but without it there is
   * no dedupe and a retry can double-place.
   */
  async placeMarketOrder(params: PlaceMarketOrderParams): Promise<OrderResult> {
    const { symbol } = params;
    const clientOrderId = validateClientOrderId(params.clientOrderId);
    const volume = normalizeVolume(symbol, params.volumeUnits);
    if (!(params.stopLossPips > 0) || !(params.takeProfitPips > 0)) {
      throw new CTraderError('Market orders require positive stopLossPips and takeProfitPips', 'rejected');
    }

    return this.runIntent(
      clientOrderId,
      params.label,
      ['market', symbol.symbolId, params.side, volume, params.stopLossPips, params.takeProfitPips, params.label, params.comment],
      async () => {
        // Relative prices are expressed in 1/100000 of a price unit.
        // EURUSD: pipPosition 4 -> 1 pip = 10 relative units; USDJPY: pipPosition 2 -> 1000.
        const pipToRelative = (pips: number): number => Math.round(pips * 10 ** (5 - symbol.pipPosition));

        const msg = await this.request(
          PAYLOAD.NEW_ORDER_REQ,
          {
            ctidTraderAccountId: this.accountId,
            symbolId: symbol.symbolId,
            orderType: ORDER_TYPE_MARKET,
            tradeSide: TRADE_SIDE[params.side],
            volume,
            relativeStopLoss: pipToRelative(params.stopLossPips),
            relativeTakeProfit: pipToRelative(params.takeProfitPips),
            label: params.label.slice(0, 100),
            comment: withIntentMarker(params.comment, clientOrderId),
            ...(clientOrderId ? { clientOrderId } : {}),
          },
          (m) => {
            if (m.payloadType !== PAYLOAD.EXECUTION_EVENT) return false;
            const t = executionTypeOf(m.payload ?? {});
            return t === EXECUTION.FILLED || t === EXECUTION.PARTIAL_FILL || t === EXECUTION.REJECTED;
          },
        );

        const payload = msg.payload ?? {};
        const type = executionTypeOf(payload);
        if (type === EXECUTION.REJECTED) {
          throw new CTraderError(`Order rejected: ${String(payload.errorCode ?? 'unknown reason')}`, 'rejected');
        }
        return this.parseExecution(payload, type === EXECUTION.PARTIAL_FILL ? 'partially_filled' : 'filled', clientOrderId);
      },
    );
  }

  /**
   * Places a pending LIMIT order with absolute SL/TP and a required
   * GOOD_TILL_DATE expiry, then waits for the first definitive execution
   * event: accepted (working), filled, partially filled, rejected,
   * cancelled or expired. A broker rejection is returned as
   * status 'rejected' rather than thrown; transport/order errors still throw.
   */
  async placeLimitOrder(params: PlaceLimitOrderParams): Promise<OrderResult> {
    const { symbol } = params;
    const clientOrderId = validateClientOrderId(params.clientOrderId);
    const volume = normalizeVolume(symbol, params.volumeUnits);
    const label = params.label ?? '';
    const comment = params.comment ?? '';

    for (const [name, value] of [
      ['limitPrice', params.limitPrice],
      ['stopLoss', params.stopLoss],
      ['takeProfit', params.takeProfit],
    ] as const) {
      if (!Number.isFinite(value) || value <= 0) {
        throw new CTraderError(`${name} must be a positive absolute price`, 'rejected');
      }
    }
    if (!Number.isFinite(params.expirationTimestamp) || params.expirationTimestamp <= Date.now()) {
      throw new CTraderError('expirationTimestamp is required and must be in the future (epoch ms)', 'rejected');
    }
    const slTpOk =
      params.side === 'BUY'
        ? params.stopLoss < params.limitPrice && params.limitPrice < params.takeProfit
        : params.takeProfit < params.limitPrice && params.limitPrice < params.stopLoss;
    if (!slTpOk) {
      throw new CTraderError(
        `For a ${params.side} limit order, stopLoss/takeProfit must bracket limitPrice on the correct sides`,
        'rejected',
      );
    }

    return this.runIntent(
      clientOrderId,
      label,
      [
        'limit',
        symbol.symbolId,
        params.side,
        volume,
        params.limitPrice,
        params.stopLoss,
        params.takeProfit,
        Math.floor(params.expirationTimestamp),
        label,
        comment,
      ],
      async () => {
        const msg = await this.request(
          PAYLOAD.NEW_ORDER_REQ,
          {
            ctidTraderAccountId: this.accountId,
            symbolId: symbol.symbolId,
            orderType: ORDER_TYPE_LIMIT,
            tradeSide: TRADE_SIDE[params.side],
            volume,
            limitPrice: params.limitPrice,
            stopLoss: params.stopLoss,
            takeProfit: params.takeProfit,
            timeInForce: TIME_IN_FORCE_GOOD_TILL_DATE,
            expirationTimestamp: Math.floor(params.expirationTimestamp),
            label: label.slice(0, 100),
            comment: withIntentMarker(comment, clientOrderId),
            ...(clientOrderId ? { clientOrderId } : {}),
          },
          (m) => {
            if (m.payloadType !== PAYLOAD.EXECUTION_EVENT) return false;
            const t = executionTypeOf(m.payload ?? {});
            return (
              t === EXECUTION.ACCEPTED ||
              t === EXECUTION.FILLED ||
              t === EXECUTION.PARTIAL_FILL ||
              t === EXECUTION.REJECTED ||
              t === EXECUTION.CANCELLED ||
              t === EXECUTION.EXPIRED
            );
          },
        );

        const payload = msg.payload ?? {};
        const statusByType: Record<number, OrderResultStatus> = {
          [EXECUTION.ACCEPTED]: 'accepted',
          [EXECUTION.FILLED]: 'filled',
          [EXECUTION.PARTIAL_FILL]: 'partially_filled',
          [EXECUTION.REJECTED]: 'rejected',
          [EXECUTION.CANCELLED]: 'cancelled',
          [EXECUTION.EXPIRED]: 'expired',
        };
        const status = statusByType[executionTypeOf(payload) ?? -1] ?? 'accepted';
        return this.parseExecution(payload, status, clientOrderId);
      },
    );
  }

  /** Cancels a pending order and waits for the cancellation execution event. */
  async cancelOrder(orderId: string | number): Promise<OrderResult> {
    const id = num(orderId);
    if (id === null || !Number.isInteger(id) || id <= 0) {
      throw new CTraderError(`orderId must be a positive integer, got ${String(orderId)}`, 'rejected');
    }
    const msg = await this.request(
      PAYLOAD.CANCEL_ORDER_REQ,
      { ctidTraderAccountId: this.accountId, orderId: id },
      (m) => {
        if (m.payloadType !== PAYLOAD.EXECUTION_EVENT) return false;
        const t = executionTypeOf(m.payload ?? {});
        return t === EXECUTION.CANCELLED || t === EXECUTION.CANCEL_REJECTED || t === EXECUTION.REJECTED || t === EXECUTION.EXPIRED;
      },
    );
    const payload = msg.payload ?? {};
    const type = executionTypeOf(payload);
    if (type === EXECUTION.CANCEL_REJECTED || type === EXECUTION.REJECTED) {
      throw new CTraderError(
        `Cancel rejected for order ${id}: ${String(payload.errorCode ?? 'unknown reason')}`,
        'rejected',
      );
    }
    const result = this.parseExecution(payload, type === EXECUTION.EXPIRED ? 'expired' : 'cancelled');
    if (!result.orderId) result.orderId = String(id);
    for (const record of this.intents.values()) {
      if (record.result?.orderId === String(id)) {
        record.result = { ...record.result, status: result.status };
        record.updatedAt = Date.now();
      }
    }
    return result;
  }

  /**
   * Closes (part of) an open position. volumeUnits is in units, converted to
   * protocol cents. Waits for the fill/partial-fill/rejection execution event.
   */
  async closePosition(positionId: string | number, volumeUnits: number): Promise<OrderResult> {
    const id = num(positionId);
    if (id === null || !Number.isInteger(id) || id <= 0) {
      throw new CTraderError(`positionId must be a positive integer, got ${String(positionId)}`, 'rejected');
    }
    if (!Number.isFinite(volumeUnits) || volumeUnits <= 0) {
      throw new CTraderError(`volumeUnits must be positive, got ${volumeUnits}`, 'rejected');
    }
    const volume = Math.round(volumeUnits * 100);
    if (volume <= 0) throw new CTraderError(`volumeUnits ${volumeUnits} rounds to zero protocol volume`, 'rejected');

    const msg = await this.request(
      PAYLOAD.CLOSE_POSITION_REQ,
      { ctidTraderAccountId: this.accountId, positionId: id, volume },
      (m) => {
        if (m.payloadType !== PAYLOAD.EXECUTION_EVENT) return false;
        const t = executionTypeOf(m.payload ?? {});
        return t === EXECUTION.FILLED || t === EXECUTION.PARTIAL_FILL || t === EXECUTION.REJECTED;
      },
    );
    const payload = msg.payload ?? {};
    const type = executionTypeOf(payload);
    if (type === EXECUTION.REJECTED) {
      throw new CTraderError(
        `Close rejected for position ${id}: ${String(payload.errorCode ?? 'unknown reason')}`,
        'rejected',
      );
    }
    const result = this.parseExecution(payload, type === EXECUTION.PARTIAL_FILL ? 'partially_filled' : 'closed');
    if (!result.positionId) result.positionId = String(id);
    if (result.status === 'closed') {
      for (const record of this.intents.values()) {
        if (record.result?.positionId === String(id)) {
          record.result = { ...record.result, status: 'closed' };
          record.updatedAt = Date.now();
        }
      }
    }
    return result;
  }

  // ------------------------------------------------------------------
  // Transport
  // ------------------------------------------------------------------

  private call(requestType: number, responseType: number, payload: Payload): Promise<Payload> {
    return this.request(requestType, payload, (m) => m.payloadType === responseType).then(
      (m) => m.payload ?? {},
    );
  }

  private request(
    payloadType: number,
    payload: Payload,
    isFinal: (msg: WireMessage) => boolean,
  ): Promise<WireMessage> {
    const remaining = this.deadlineAt - Date.now();
    if (remaining <= 0) {
      return Promise.reject(new CTraderError('Execution time budget exhausted', 'timeout'));
    }

    return new Promise<WireMessage>((resolve, reject) => {
      const id = `req-${++this.seq}`;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CTraderError(`Timed out waiting for response to payloadType ${payloadType}`, 'timeout'));
      }, Math.min(remaining, REQUEST_TIMEOUT_MS));

      this.pending.set(id, { resolve, reject, isFinal, timer });

      this.ws.send(JSON.stringify({ clientMsgId: id, payloadType, payload }), (err) => {
        if (err) {
          const p = this.take(id);
          p?.reject(new CTraderError(`Send failed: ${err.message}`, 'connection'));
        }
      });
    });
  }

  private handleMessage(text: string): void {
    let msg: WireMessage;
    try {
      msg = JSON.parse(text) as WireMessage;
    } catch {
      return;
    }
    if (msg.payloadType === PAYLOAD.SPOT_EVENT) {
      this.spotCollector?.feed(msg.payload ?? {});
      return;
    }
    if (msg.payloadType === PAYLOAD.HEARTBEAT || !msg.clientMsgId) return;

    const pending = this.pending.get(msg.clientMsgId);
    if (!pending) return;

    if (ERROR_PAYLOADS.has(msg.payloadType)) {
      this.take(msg.clientMsgId);
      const p = msg.payload ?? {};
      pending.reject(
        new CTraderError(`${String(p.errorCode ?? 'ERROR')}: ${String(p.description ?? 'no description')}`, 'api'),
      );
      return;
    }

    if (pending.isFinal(msg)) {
      this.take(msg.clientMsgId);
      pending.resolve(msg);
    }
  }

  private take(id: string): Pending | undefined {
    const p = this.pending.get(id);
    if (p) {
      clearTimeout(p.timer);
      this.pending.delete(id);
    }
    return p;
  }

  private rejectAll(err: Error): void {
    for (const id of [...this.pending.keys()]) {
      this.take(id)?.reject(err);
    }
  }
}
