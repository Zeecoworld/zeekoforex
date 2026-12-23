import type { BrokerEnvironment, Timeframe, TradeSide } from './trading';

export type AccountSummary = {
  balance: number;
  equity: number | null;
  unrealizedPnl: number | null;
  usedMargin: number;
  freeMargin: number | null;
  marginLevel: number | null;
  currency: string;
  leverage: number | null;
  login: number | null;
  broker: string | null;
};

export type LivePosition = {
  positionId: string;
  symbol: string;
  side: TradeSide | null;
  volumeUnits: number;
  entryPrice: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  swap: number;
  commission: number;
  unrealizedPnl: number | null;
  openedAt: number | null;
};

export type ClosedDeal = {
  positionId: string;
  symbol: string;
  side: TradeSide | null;
  volumeUnits: number;
  entryPrice: number | null;
  exitPrice: number | null;
  pnl: number;
  closedAt: number | null;
};

export type AccountSnapshot = {
  environment: BrokerEnvironment;
  fetchedAt: string;
  account: AccountSummary;
  positions: LivePosition[];
  history: ClosedDeal[];
  realizedPnl14d: number;
};

export type BrokerStatus = {
  environment: BrokerEnvironment;
  configured: boolean;
  source: 'database' | 'env' | 'none';
  accountId: number | null;
  appCredentialsSet: boolean;
  encryptionKeySet: boolean;
};

export type BrokerAccountOption = {
  accountId: number;
  isLive: boolean;
  login: number | null;
  broker: string | null;
};

/** A backtest can only be queued for a mandate rule set (3 current strategies; Model A/B retired). */
export type BacktestParams = {
  ruleSetId: string;
};

export type BacktestJobStatus = 'queued' | 'running' | 'done' | 'error';

/** What the position-size calculator needs to know about one symbol on the user's account. */
export type SizingContext = {
  symbol: string;
  currency: string;
  balance: number;
  pipSize: number;
  /** Value of one pip for ONE unit, in the account currency. */
  pipValuePerUnit: number;
  minUnits: number;
  maxUnits: number;
  stepUnits: number;
  /** How the quote currency was converted to the account currency (for transparency). */
  conversion: string;
};

export type JournalOutcome = 'open' | 'win' | 'loss' | 'breakeven';

export type JournalEntry = {
  id: string;
  user_id: string;
  symbol: string;
  side: TradeSide;
  setup: string;
  entry_price: number | null;
  stop_loss_pips: number;
  take_profit_pips: number | null;
  units: number;
  risk_amount: number | null;
  notes: string | null;
  outcome: JournalOutcome;
  result_pips: number | null;
  opened_at: string;
  closed_at: string | null;
  created_at: string;
};

/** A frozen strategy+pair rule set (ct_rule_sets). kind 'mandate',
 *  hypothesis = strategy id (legacy 'model_ab' rows are retired history),
 *  versioned per (strategy, pair), backtested exactly once. */
export type RuleSet = {
  id: string;
  user_id: string;
  study_id: string | null;
  kind?: 'study' | 'mandate';
  /** Per-pair version (database-assigned). Absent on pre-versioning rows = v1. */
  version?: number;
  /** Set when a spent FAIL version was cleared/archived out of sight. */
  archived_at?: string | null;
  hypothesis: 'model_ab' | 'london_breakout' | 'range_mean_reversion' | 'trend_pullback';
  symbol: string;
  timeframe: Timeframe;
  reason: string;
  parameters: Record<string, unknown>;
  spread_pips: number;
  created_at: string;
};

/** A mandate backtest job result, stored in ct_backtest_jobs.result.
 *  `verdict` is the single PASS/FAIL the database gate reads (from
 *  mandate.worthDemo); the full mandate result rides under `mandate`. */
export type MandateBacktestJobResult = {
  kind: 'mandate';
  verdict: 'PASS' | 'FAIL';
  /** worthDemo checks (the demo verdict). */
  checks: Array<{ label: string; ok: boolean; detail: string }>;
  /** worthLiveForward checks (shown for information; live needs demo first). */
  liveChecks: Array<{ label: string; ok: boolean; detail: string }>;
  mandate: import('../netlify/lib/mandate-backtest').MandateBacktestResult;
  symbol: string;
  mode: 'two_strategy' | 'model_ab';
  strategy?: 'london_breakout' | 'range_mean_reversion' | 'trend_pullback';
  timeframe: string;
  days: number;
  years: number;
  spreadPips: number;
  barCount: number;
  from: number;
  to: number;
  notes: string[];
};
