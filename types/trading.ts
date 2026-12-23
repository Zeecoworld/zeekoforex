export type BrokerEnvironment = 'demo' | 'live';
export type TradeSide = 'BUY' | 'SELL';
export type TradeStatus = 'pending' | 'open' | 'closed' | 'rejected' | 'error';
export type Timeframe = 'M1' | 'M5' | 'M15' | 'M30' | 'H1' | 'H4' | 'D1';

export type StrategyConfig = {
  id: string;
  user_id: string;
  name: string;
  symbol: string;
  timeframe: Timeframe;
  is_running: boolean;
  /** The backtested rule set this strategy was built from (always set for mandate strategies). */
  rule_set_id: string | null;
  /** Fixed position size in base-currency units (1000 = 0.01 lot on most FX symbols). */
  lot_size_units: number;
  stop_loss_pips: number;
  take_profit_pips: number;
  max_open_positions: number;
  parameters: Record<string, unknown>;
  last_run_at: string | null;
  last_run_status: string | null;
  created_at: string;
  updated_at: string;
};

export type Trade = {
  id: string;
  user_id: string;
  strategy_id: string | null;
  broker_order_id: string | null;
  broker_position_id: string | null;
  symbol: string;
  side: TradeSide;
  volume_units: number;
  entry_price: number | null;
  exit_price: number | null;
  stop_loss_pips: number | null;
  take_profit_pips: number | null;
  pnl: number | null;
  status: TradeStatus;
  environment: BrokerEnvironment;
  error_message: string | null;
  opened_at: string | null;
  closed_at: string | null;
  created_at: string;
};

export type BrokerConfigRow = {
  id: string;
  user_id: string;
  environment: BrokerEnvironment;
  ctid_trader_account_id: number;
  access_token_enc: string;
  refresh_token_enc: string | null;
  token_expires_at: string | null;
};
