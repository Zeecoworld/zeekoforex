create or replace function public.ct_set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create table if not exists public.ct_journal_entries (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null references auth.users (id) on delete cascade,
  symbol           text not null,
  side             text not null check (side in ('BUY', 'SELL')),
  setup            text not null default 'untagged',
  entry_price      numeric(18, 5),
  stop_loss_pips   numeric(8, 1) not null check (stop_loss_pips > 0),
  take_profit_pips numeric(8, 1),
  units            integer not null check (units > 0),
  risk_amount      numeric(12, 2),
  notes            text,
  outcome          text not null default 'open' check (outcome in ('open', 'win', 'loss', 'breakeven')),
  result_pips      numeric(10, 1),
  opened_at        timestamptz not null default now(),
  closed_at        timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create index if not exists idx_ct_journal_user_opened on public.ct_journal_entries (user_id, opened_at desc);

drop trigger if exists trg_ct_journal_entries_updated_at on public.ct_journal_entries;
create trigger trg_ct_journal_entries_updated_at
  before update on public.ct_journal_entries
  for each row execute function public.ct_set_updated_at();

alter table public.ct_journal_entries enable row level security;

drop policy if exists "Users read own journal" on public.ct_journal_entries;
create policy "Users read own journal" on public.ct_journal_entries
  for select to authenticated using ((select auth.uid()) = user_id);

drop policy if exists "Users add own journal entries" on public.ct_journal_entries;
create policy "Users add own journal entries" on public.ct_journal_entries
  for insert to authenticated with check ((select auth.uid()) = user_id);

drop policy if exists "Users edit own journal entries" on public.ct_journal_entries;
create policy "Users edit own journal entries" on public.ct_journal_entries
  for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

drop policy if exists "Users delete own journal entries" on public.ct_journal_entries;
create policy "Users delete own journal entries" on public.ct_journal_entries
  for delete to authenticated using ((select auth.uid()) = user_id);

grant select, insert, update, delete on public.ct_journal_entries to authenticated;
grant select, insert, update, delete on public.ct_journal_entries to service_role;

notify pgrst, 'reload schema';
