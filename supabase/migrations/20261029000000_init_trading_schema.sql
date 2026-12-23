-- =====================================================================
-- Trading platform schema
-- Tables: ct_user_broker_config, ct_strategy_configs, ct_trades
-- =====================================================================

create or replace function public.ct_set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- ---------------------------------------------------------------------
-- ct_user_broker_config: encrypted cTrader credentials per user/environment
-- Tokens are AES-256-GCM encrypted by the server before insert.
-- The browser can NEVER read the token columns (column-level grants below).
-- ---------------------------------------------------------------------
create table public.ct_user_broker_config (
  id                      uuid primary key default gen_random_uuid(),
  user_id                 uuid not null references auth.users (id) on delete cascade,
  environment             text not null default 'demo' check (environment in ('demo', 'live')),
  ctid_trader_account_id  bigint not null,
  access_token_enc        text not null,
  refresh_token_enc       text,
  token_expires_at        timestamptz,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now(),
  unique (user_id, environment)
);

create trigger trg_ct_user_broker_config_updated_at
  before update on public.ct_user_broker_config
  for each row execute function public.ct_set_updated_at();

alter table public.ct_user_broker_config enable row level security;

create policy "Users can read own broker config metadata"
  on public.ct_user_broker_config for select to authenticated
  using ((select auth.uid()) = user_id);

-- No client-side writes; tokens are written by trusted server code (service role).
revoke all on public.ct_user_broker_config from anon, authenticated;
grant select (id, user_id, environment, ctid_trader_account_id, token_expires_at, created_at, updated_at)
  on public.ct_user_broker_config to authenticated;

-- ---------------------------------------------------------------------
-- ct_strategy_configs
-- ---------------------------------------------------------------------
create table public.ct_strategy_configs (
  id                  uuid primary key default gen_random_uuid(),
  user_id             uuid not null references auth.users (id) on delete cascade,
  name                text not null,
  symbol              text not null default 'EURUSD',
  timeframe           text not null default 'M15'
                        check (timeframe in ('M1', 'M5', 'M15', 'M30', 'H1', 'H4', 'D1')),
  is_running          boolean not null default false,
  lot_size_units      integer not null default 1000 check (lot_size_units > 0),
  stop_loss_pips      numeric(8, 1) not null default 20 check (stop_loss_pips > 0),
  take_profit_pips    numeric(8, 1) not null default 40 check (take_profit_pips > 0),
  max_open_positions  integer not null default 1 check (max_open_positions > 0),
  parameters          jsonb not null default '{}'::jsonb,
  last_run_at         timestamptz,
  last_run_status     text,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

create index idx_ct_strategy_configs_running on public.ct_strategy_configs (is_running) where is_running;
create index idx_ct_strategy_configs_user on public.ct_strategy_configs (user_id);

create trigger trg_ct_strategy_configs_updated_at
  before update on public.ct_strategy_configs
  for each row execute function public.ct_set_updated_at();

alter table public.ct_strategy_configs enable row level security;

create policy "Users can read own strategies"
  on public.ct_strategy_configs for select to authenticated
  using ((select auth.uid()) = user_id);

create policy "Users can create own strategies"
  on public.ct_strategy_configs for insert to authenticated
  with check ((select auth.uid()) = user_id);

create policy "Users can update own strategies"
  on public.ct_strategy_configs for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create policy "Users can delete own strategies"
  on public.ct_strategy_configs for delete to authenticated
  using ((select auth.uid()) = user_id);

-- ---------------------------------------------------------------------
-- trades (audit log; written only by the engine via service role)
-- ---------------------------------------------------------------------
create table public.ct_trades (
  id                  uuid primary key default gen_random_uuid(),
  user_id             uuid not null references auth.users (id) on delete cascade,
  strategy_id         uuid references public.ct_strategy_configs (id) on delete set null,
  broker_order_id     text,
  broker_position_id  text,
  symbol              text not null,
  side                text not null check (side in ('BUY', 'SELL')),
  volume_units        integer not null check (volume_units > 0),
  entry_price         numeric(18, 5),
  exit_price          numeric(18, 5),
  stop_loss_pips      numeric(8, 1),
  take_profit_pips    numeric(8, 1),
  pnl                 numeric(18, 2),
  status              text not null default 'pending'
                        check (status in ('pending', 'open', 'closed', 'rejected', 'error')),
  environment         text not null default 'demo' check (environment in ('demo', 'live')),
  error_message       text,
  raw_response        jsonb,
  opened_at           timestamptz,
  closed_at           timestamptz,
  created_at          timestamptz not null default now()
);

create index idx_ct_trades_user_created on public.ct_trades (user_id, created_at desc);
create index idx_ct_trades_strategy_status on public.ct_trades (strategy_id, status);
create unique index uq_ct_trades_env_position
  on public.ct_trades (environment, broker_position_id)
  where broker_position_id is not null;

alter table public.ct_trades enable row level security;

create policy "Users can read own trades"
  on public.ct_trades for select to authenticated
  using ((select auth.uid()) = user_id);
-- No insert/update/delete policies: only the service role (engine) writes trades.

-- ---------------------------------------------------------------------
-- Realtime
-- ---------------------------------------------------------------------
alter table public.ct_trades replica identity full;
alter publication supabase_realtime add table public.ct_trades;
-- Lets the dashboard reflect toggles from other tabs and engine status updates:
alter publication supabase_realtime add table public.ct_strategy_configs;

-- ---------------------------------------------------------------------
-- Explicit privileges (newer Supabase projects no longer expose new tables automatically)
-- ---------------------------------------------------------------------
grant select, insert, update, delete on public.ct_strategy_configs to authenticated;
grant select on public.ct_trades to authenticated;
grant select, insert, update, delete on public.ct_user_broker_config to service_role;
grant select, insert, update, delete on public.ct_strategy_configs to service_role;
grant select, insert, update, delete on public.ct_trades to service_role;

notify pgrst, 'reload schema';
