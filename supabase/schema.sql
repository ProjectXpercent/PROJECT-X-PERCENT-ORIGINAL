-- PROJECT X PERCENT — balance storage for Supabase.
-- Run this file once in Supabase: SQL Editor -> New query -> paste -> Run.
--
-- The browser never reads or writes this table directly.
-- Only the `balance` Edge Function (service role key) touches it.

create table if not exists public.balances (
  firebase_uid text primary key,
  email text,
  balance_php numeric(14, 8) not null default 0 check (balance_php >= 0),
  total_points bigint not null default 0,
  updated_at timestamptz not null default now()
);

-- Row Level Security on with no policies = no browser access at all.
alter table public.balances enable row level security;

-- Extra columns added after the first release.
alter table public.balances add column if not exists last_seen_at timestamptz not null default now();
alter table public.balances add column if not exists email_verified boolean not null default false;
alter table public.balances add column if not exists welcome_bonus_paid boolean not null default false;

-- Referral program: each player gets one unique code, and a new account can be
-- tied to the player whose link it used. A successful (verified) referral pays ₱2.
alter table public.balances add column if not exists referral_code text;
alter table public.balances add column if not exists referred_by text;
-- The app must be downloaded or signed in to before a referral bonus is paid.
alter table public.balances add column if not exists app_downloaded_at timestamptz;
alter table public.balances add column if not exists app_login_at timestamptz;
create unique index if not exists balances_referral_code_idx
  on public.balances (referral_code) where referral_code is not null;

create table if not exists public.referrals (
  id uuid primary key default gen_random_uuid(),
  referrer_uid text not null,
  referred_uid text not null unique,
  referred_email text,
  bonus_php numeric(14, 2) not null default 2,
  status text not null default 'Pending' check (status in ('Pending', 'Success')),
  created_at timestamptz not null default now(),
  paid_at timestamptz
);

create index if not exists referrals_referrer_idx
  on public.referrals (referrer_uid, created_at desc);

alter table public.referrals enable row level security;

-- Gives the player a referral code if the row does not have one yet.
create or replace function public.ensure_referral_code(p_uid text)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  code text;
begin
  update public.balances
     set referral_code = 'PX' || upper(substr(md5(firebase_uid), 1, 8))
   where firebase_uid = p_uid and referral_code is null;

  select referral_code into code from public.balances where firebase_uid = p_uid;
  return code;
end;
$$;

revoke all on function public.ensure_referral_code(text) from public;
revoke all on function public.ensure_referral_code(text) from anon, authenticated;
grant execute on function public.ensure_referral_code(text) to service_role;

drop function if exists public.register_platform_user(text, text, boolean);

-- Puts an account on the admin list as soon as it signs in, verified or not.
-- A new account can carry the referral code from the link it signed up with.
-- New accounts start with a ₱0.00 balance. Balance is earned only.
create or replace function public.register_platform_user(
  p_uid text,
  p_email text,
  p_verified boolean default false,
  p_referral_code text default null
)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare
  current_balance numeric;
  existed boolean;
  referrer_uid text;
  my_code text;
begin
  select exists(select 1 from public.balances where firebase_uid = p_uid) into existed;
  my_code := 'PX' || upper(substr(md5(p_uid), 1, 8));

  if not existed and p_referral_code is not null and length(trim(p_referral_code)) > 0 then
    select firebase_uid into referrer_uid
      from public.balances
     where referral_code = upper(trim(p_referral_code))
       and firebase_uid <> p_uid
     limit 1;
  end if;

  insert into public.balances (firebase_uid, email, balance_php, total_points, email_verified, welcome_bonus_paid, referral_code, referred_by, last_seen_at, updated_at)
  values (p_uid, p_email, 0, 0, coalesce(p_verified, false), false, my_code, referrer_uid, now(), now())
  on conflict (firebase_uid) do update
    set email = coalesce(excluded.email, public.balances.email),
        email_verified = public.balances.email_verified or excluded.email_verified,
        referral_code = coalesce(public.balances.referral_code, excluded.referral_code),
        last_seen_at = now(),
        updated_at = now();

  if referrer_uid is not null then
    insert into public.referrals (referrer_uid, referred_uid, referred_email, bonus_php, status)
    values (referrer_uid, p_uid, p_email, 2, 'Pending')
    on conflict (referred_uid) do nothing;
  end if;

  select balance_php into current_balance
    from public.balances
    where firebase_uid = p_uid;

  return coalesce(current_balance, 0);
end;
$$;

revoke all on function public.register_platform_user(text, text, boolean, text) from public;
revoke all on function public.register_platform_user(text, text, boolean, text) from anon, authenticated;
grant execute on function public.register_platform_user(text, text, boolean, text) to service_role;

-- Pays a pending referral once the invited account has a verified email and the
-- system has seen the Android app download or an app sign-in. Returns true only
-- on the call that marks the referral Success.
create or replace function public.pay_referral_if_eligible(p_uid text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  referral_bonus constant numeric := 2;
  referrer_uid text;
  eligible boolean;
begin
  select b.referred_by,
         coalesce(b.email_verified, false)
           and (b.app_downloaded_at is not null or b.app_login_at is not null)
    into referrer_uid, eligible
    from public.balances b
   where b.firebase_uid = p_uid;

  if referrer_uid is null or coalesce(eligible, false) is not true then
    return false;
  end if;

  update public.referrals
     set status = 'Success', paid_at = now()
   where referred_uid = p_uid and status = 'Pending';
  if not found then
    return false;
  end if;

  update public.balances
     set balance_php = balance_php + referral_bonus,
         updated_at = now()
   where firebase_uid = referrer_uid;
  return true;
end;
$$;

revoke all on function public.pay_referral_if_eligible(text) from public;
revoke all on function public.pay_referral_if_eligible(text) from anon, authenticated;

-- Records an app download or app sign-in for the signed-in player, then checks
-- whether that completes a pending referral.
create or replace function public.mark_referral_app_activity(
  p_uid text,
  p_source text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  detected boolean := false;
  paid boolean := false;
begin
  if p_source = 'download' then
    update public.balances
       set app_downloaded_at = coalesce(app_downloaded_at, now()),
           last_seen_at = now(),
           updated_at = now()
     where firebase_uid = p_uid;
  elsif p_source = 'login' then
    update public.balances
       set app_login_at = coalesce(app_login_at, now()),
           last_seen_at = now(),
           updated_at = now()
     where firebase_uid = p_uid;
  else
    return jsonb_build_object('ok', false, 'error', 'invalid_source');
  end if;

  paid := public.pay_referral_if_eligible(p_uid);
  select (app_downloaded_at is not null or app_login_at is not null)
    into detected
    from public.balances
   where firebase_uid = p_uid;

  return jsonb_build_object(
    'ok', true,
    'appDetected', coalesce(detected, false),
    'referralPaid', coalesce(paid, false)
  );
end;
$$;

revoke all on function public.mark_referral_app_activity(text, text) from public;
revoke all on function public.mark_referral_app_activity(text, text) from anon, authenticated;
grant execute on function public.mark_referral_app_activity(text, text) to service_role;

drop function if exists public.grant_welcome_bonus(text, text);

-- Creates the row on the first verified visit with a ₱0.00 balance. No free balance.
create or replace function public.grant_welcome_bonus(
  p_uid text,
  p_email text,
  p_verified boolean default true
)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare
  current_balance numeric;
begin
  insert into public.balances (firebase_uid, email, balance_php, total_points, email_verified, welcome_bonus_paid, referral_code, last_seen_at, updated_at)
  values (p_uid, p_email, 0, 0, coalesce(p_verified, true), false,
          'PX' || upper(substr(md5(p_uid), 1, 8)), now(), now())
  on conflict (firebase_uid) do update
    set email = coalesce(excluded.email, public.balances.email),
        email_verified = public.balances.email_verified or excluded.email_verified,
        referral_code = coalesce(public.balances.referral_code, excluded.referral_code),
        last_seen_at = now(),
        updated_at = now();

  -- Pay the referrer once the invited account is verified and the app download
  -- or app sign-in has also been recorded.
  perform public.pay_referral_if_eligible(p_uid);

  select balance_php into current_balance
    from public.balances
    where firebase_uid = p_uid;

  return coalesce(current_balance, 0);
end;
$$;

revoke all on function public.grant_welcome_bonus(text, text, boolean) from public;
revoke all on function public.grant_welcome_bonus(text, text, boolean) from anon, authenticated;
grant execute on function public.grant_welcome_bonus(text, text, boolean) to service_role;

-- Atomic add (no lost updates when two games finish together).
create or replace function public.credit_balance(
  p_uid text,
  p_email text,
  p_amount numeric,
  p_points integer
)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare
  new_balance numeric;
begin
  insert into public.balances (firebase_uid, email, balance_php, total_points, updated_at)
  values (p_uid, p_email, greatest(p_amount, 0), greatest(p_points, 0), now())
  on conflict (firebase_uid) do update
    set balance_php = public.balances.balance_php + greatest(p_amount, 0),
        total_points = public.balances.total_points + greatest(p_points, 0),
        email = coalesce(excluded.email, public.balances.email),
        updated_at = now()
  returning balance_php into new_balance;

  return new_balance;
end;
$$;

-- Only the server (service role) may call this function.
revoke all on function public.credit_balance(text, text, numeric, integer) from public;
revoke all on function public.credit_balance(text, text, numeric, integer) from anon, authenticated;
grant execute on function public.credit_balance(text, text, numeric, integer) to service_role;

-- One row per finished game round. The browser sends a unique reward id with
-- each round, so a round that is sent again after a lost connection is paid
-- only once.
create table if not exists public.reward_credits (
  reward_id text primary key,
  firebase_uid text not null,
  game text,
  points integer not null default 0,
  amount_php numeric(14, 8) not null default 0,
  created_at timestamptz not null default now()
);

create index if not exists reward_credits_uid_idx
  on public.reward_credits (firebase_uid, created_at desc);

alter table public.reward_credits enable row level security;

-- Pays a round once per reward id. A second call with the same reward id
-- returns credited = false and the balance stays the same.
create or replace function public.credit_balance_once(
  p_uid text,
  p_email text,
  p_reward_id text,
  p_amount numeric,
  p_points integer,
  p_game text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  inserted_id text;
  new_balance numeric;
begin
  insert into public.reward_credits (reward_id, firebase_uid, game, points, amount_php)
  values (p_reward_id, p_uid, p_game, greatest(p_points, 0), greatest(p_amount, 0))
  on conflict (reward_id) do nothing
  returning reward_id into inserted_id;

  if inserted_id is not null then
    insert into public.balances (firebase_uid, email, balance_php, total_points, updated_at)
    values (p_uid, p_email, greatest(p_amount, 0), greatest(p_points, 0), now())
    on conflict (firebase_uid) do update
      set balance_php = public.balances.balance_php + greatest(p_amount, 0),
          total_points = public.balances.total_points + greatest(p_points, 0),
          email = coalesce(excluded.email, public.balances.email),
          updated_at = now()
    returning balance_php into new_balance;

    return jsonb_build_object('balancePhp', new_balance, 'credited', true);
  end if;

  select balance_php into new_balance from public.balances where firebase_uid = p_uid;
  return jsonb_build_object('balancePhp', coalesce(new_balance, 0), 'credited', false);
end;
$$;

revoke all on function public.credit_balance_once(text, text, text, numeric, integer, text) from public;
revoke all on function public.credit_balance_once(text, text, text, numeric, integer, text) from anon, authenticated;
grant execute on function public.credit_balance_once(text, text, text, numeric, integer, text) to service_role;

-- ============================================================================
-- Flappy Bird lives (3 per round; only the rewarded video refills them)
-- The browser never writes this column directly: only the `balance` Edge
-- Function (service role) changes it through these functions.
-- ============================================================================
alter table public.balances add column if not exists flappy_lives integer not null default 3;
alter table public.balances drop constraint if exists balances_flappy_lives_check;
alter table public.balances add constraint balances_flappy_lives_check
  check (flappy_lives between 0 and 3);

-- Creates the row if needed and returns the saved lives.
create or replace function public.get_flappy_lives(p_uid text)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  lives integer;
begin
  insert into public.balances (firebase_uid, flappy_lives)
  values (p_uid, 3)
  on conflict (firebase_uid) do nothing;

  select flappy_lives into lives from public.balances where firebase_uid = p_uid;
  return coalesce(lives, 3);
end;
$$;

revoke all on function public.get_flappy_lives(text) from public;
revoke all on function public.get_flappy_lives(text) from anon, authenticated;
grant execute on function public.get_flappy_lives(text) to service_role;

-- Takes one life off. Never goes below 0. Returns the new count.
create or replace function public.lose_flappy_life(p_uid text)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  lives integer;
begin
  insert into public.balances (firebase_uid, flappy_lives)
  values (p_uid, 3)
  on conflict (firebase_uid) do nothing;

  update public.balances
     set flappy_lives = greatest(flappy_lives - 1, 0),
         updated_at = now()
   where firebase_uid = p_uid
  returning flappy_lives into lives;

  return coalesce(lives, 0);
end;
$$;

revoke all on function public.lose_flappy_life(text) from public;
revoke all on function public.lose_flappy_life(text) from anon, authenticated;
grant execute on function public.lose_flappy_life(text) to service_role;

-- Rewarded video finished: gives 3 lives again. Returns the new count.
create or replace function public.refill_flappy_lives(p_uid text)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  lives integer;
begin
  insert into public.balances (firebase_uid, flappy_lives)
  values (p_uid, 3)
  on conflict (firebase_uid) do update
    set flappy_lives = 3,
        updated_at = now()
  returning flappy_lives into lives;

  return coalesce(lives, 3);
end;
$$;

revoke all on function public.refill_flappy_lives(text) from public;
revoke all on function public.refill_flappy_lives(text) from anon, authenticated;
grant execute on function public.refill_flappy_lives(text) to service_role;

-- ============================================================================
-- Withdrawal requests
-- The browser sends a request through the `withdraw` Edge Function. The amount
-- is taken off the balance at once. An admin approves (pays out) or rejects
-- (money goes back) through the `admin` Edge Function.
-- ============================================================================

create table if not exists public.withdrawals (
  id uuid primary key default gen_random_uuid(),
  firebase_uid text not null,
  email text,
  amount_php numeric(14, 8) not null check (amount_php > 0),
  payment_method text not null check (payment_method in ('GCash', 'Maya', 'Bank Transfer', 'Solana (SOL)')),
  account_number text not null,
  status text not null default 'Pending' check (status in ('Pending', 'Success', 'Rejected')),
  reference_number text,
  admin_note text,
  created_at timestamptz not null default now(),
  reviewed_at timestamptz,
  asset text not null default 'PHP' check (asset in ('PHP', 'SOL')),
  amount_sol numeric(18, 8),
  sol_php_rate numeric(14, 4)
);

-- Solana payouts: added after the first release.
alter table public.withdrawals add column if not exists asset text not null default 'PHP';
alter table public.withdrawals add column if not exists amount_sol numeric(18, 8);
alter table public.withdrawals add column if not exists sol_php_rate numeric(14, 4);
alter table public.withdrawals drop constraint if exists withdrawals_payment_method_check;
alter table public.withdrawals add constraint withdrawals_payment_method_check
  check (payment_method in ('GCash', 'Maya', 'Bank Transfer', 'Solana (SOL)'));
alter table public.withdrawals drop constraint if exists withdrawals_asset_check;
alter table public.withdrawals add constraint withdrawals_asset_check
  check (asset in ('PHP', 'SOL'));

-- Auto Solana payout columns and statuses, added after the first release.
alter table public.withdrawals add column if not exists user_id text;
alter table public.withdrawals add column if not exists wallet_address text;
alter table public.withdrawals add column if not exists tx_signature text;
alter table public.withdrawals add column if not exists payout_error text;
alter table public.withdrawals add column if not exists payout_network text;
alter table public.withdrawals add column if not exists send_after timestamptz;
alter table public.withdrawals add column if not exists manual_review boolean not null default false;
alter table public.withdrawals add column if not exists fee_sol numeric(18, 8);
alter table public.withdrawals add column if not exists fee_php numeric(14, 4);
alter table public.withdrawals drop constraint if exists withdrawals_status_check;
alter table public.withdrawals add constraint withdrawals_status_check
  check (status in ('Pending', 'Success', 'Rejected', 'pending', 'processing', 'completed', 'failed'));

create index if not exists withdrawals_status_created_idx
  on public.withdrawals (status, created_at desc);
create index if not exists withdrawals_uid_created_idx
  on public.withdrawals (firebase_uid, created_at desc);

alter table public.withdrawals enable row level security;

-- Takes the amount off the balance and creates a Pending request, in one step.
-- p_amount is always the PHP value taken off the balance. For a Solana payout,
-- p_sol_amount is the SOL amount and p_sol_php_rate is the rate used.
drop function if exists public.request_withdrawal(text, text, numeric, text, text);
create or replace function public.request_withdrawal(
  p_uid text,
  p_email text,
  p_amount numeric,
  p_method text,
  p_account text,
  p_sol_amount numeric default null,
  p_sol_php_rate numeric default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  new_id uuid;
  new_balance numeric;
  wallet text := trim(coalesce(p_account, ''));
begin
  if p_amount is null or p_amount < 5 then
    raise exception 'minimum_withdrawal';
  end if;
  if p_method not in ('GCash', 'Maya', 'Bank Transfer', 'Solana (SOL)') then
    raise exception 'invalid_method';
  end if;
  if p_method = 'Solana (SOL)' then
    if wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$' then
      raise exception 'invalid_wallet';
    end if;
    if p_sol_amount is null or p_sol_amount <= 0 or p_sol_php_rate is null or p_sol_php_rate <= 0 then
      raise exception 'invalid_amount';
    end if;
  else
    if length(wallet) < 5 or length(wallet) > 40 then
      raise exception 'invalid_account';
    end if;
  end if;

  update public.balances
    set balance_php = balance_php - p_amount,
        updated_at = now()
    where firebase_uid = p_uid
      and balance_php >= p_amount
    returning balance_php into new_balance;

  if new_balance is null then
    raise exception 'insufficient_balance';
  end if;

  insert into public.withdrawals
    (firebase_uid, user_id, email, amount_php, payment_method, account_number,
     wallet_address, asset, amount_sol, sol_php_rate, payout_network)
  values
    (p_uid, p_uid, p_email, p_amount, p_method, wallet,
     case when p_method = 'Solana (SOL)' then wallet else null end,
     case when p_method = 'Solana (SOL)' then 'SOL' else 'PHP' end,
     case when p_method = 'Solana (SOL)' then p_sol_amount else null end,
     case when p_method = 'Solana (SOL)' then p_sol_php_rate else null end,
     case when p_method = 'Solana (SOL)' then 'devnet' else null end)
  returning id into new_id;

  return new_id;
end;
$$;

-- Marks a request paid or rejected. A rejected amount goes back to the balance.
create or replace function public.review_withdrawal(
  p_id uuid,
  p_status text,
  p_reference text default null,
  p_note text default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  req public.withdrawals%rowtype;
begin
  if p_status not in ('Success', 'Rejected') then
    raise exception 'invalid_status';
  end if;

  select * into req from public.withdrawals where id = p_id for update;
  if not found then
    raise exception 'not_found';
  end if;
  if req.status <> 'Pending' then
    raise exception 'already_reviewed';
  end if;

  if p_status = 'Rejected' then
    update public.balances
      set balance_php = balance_php + req.amount_php,
          updated_at = now()
      where firebase_uid = req.firebase_uid;
  end if;

  update public.withdrawals
    set status = p_status,
        reference_number = nullif(trim(coalesce(p_reference, '')), ''),
        admin_note = nullif(trim(coalesce(p_note, '')), ''),
        reviewed_at = now()
    where id = p_id;
end;
$$;

revoke all on function public.request_withdrawal(text, text, numeric, text, text, numeric, numeric) from public;
revoke all on function public.request_withdrawal(text, text, numeric, text, text, numeric, numeric) from anon, authenticated;
grant execute on function public.request_withdrawal(text, text, numeric, text, text, numeric, numeric) to service_role;

revoke all on function public.review_withdrawal(uuid, text, text, text) from public;
revoke all on function public.review_withdrawal(uuid, text, text, text) from anon, authenticated;
grant execute on function public.review_withdrawal(uuid, text, text, text) to service_role;

-- ============================================================================
-- Announcements and the player notification bell
-- The bell shows announcements from the admin panel plus the player's own
-- withdrawal status changes. notifications_read_at marks what the player
-- has already seen.
-- ============================================================================

create table if not exists public.announcements (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  message text not null,
  created_at timestamptz not null default now()
);

create index if not exists announcements_created_idx
  on public.announcements (created_at desc);

alter table public.announcements enable row level security;

alter table public.balances
  add column if not exists notifications_read_at timestamptz not null default now();

-- ============================================================================
-- Flappy Bird highest score + leaderboard
-- Each account keeps only its highest score. The leaderboard reads this column.
-- ============================================================================

alter table public.balances
  add column if not exists flappy_best integer not null default 0;
alter table public.balances
  add column if not exists flappy_best_at timestamptz;

create index if not exists balances_flappy_best_idx
  on public.balances (flappy_best desc);

-- Saves the score only when it is higher than the saved best.
create or replace function public.record_flappy_best(p_uid text, p_score integer)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  best integer;
  clean_score integer := greatest(coalesce(p_score, 0), 0);
begin
  update public.balances
     set flappy_best = clean_score,
         flappy_best_at = now()
   where firebase_uid = p_uid
     and clean_score > flappy_best
  returning flappy_best into best;

  if best is null then
    select flappy_best into best from public.balances where firebase_uid = p_uid;
  end if;

  return coalesce(best, 0);
end;
$$;

revoke all on function public.record_flappy_best(text, integer) from public;
revoke all on function public.record_flappy_best(text, integer) from anon, authenticated;
grant execute on function public.record_flappy_best(text, integer) to service_role;

-- ============================================================================
-- Automatic Solana (SOL) payouts
-- The `auto-payout-solana` Edge Function sends SOL from the hot wallet.
-- The columns user_id (same as firebase_uid), wallet_address (same as
-- account_number for SOL), tx_signature, payout_error and payout_network, and
-- the statuses processing, completed, failed, are added next to the table.
-- ============================================================================

update public.withdrawals set user_id = firebase_uid where user_id is null;
update public.withdrawals set wallet_address = account_number
  where wallet_address is null and (asset = 'SOL' or payment_method = 'Solana (SOL)');

create index if not exists withdrawals_user_created_idx
  on public.withdrawals (user_id, created_at desc);

-- Atomically checks the limits, takes the PHP value off the balance and saves a
-- `processing` row. The caller sends the SOL after this returns. If the send
-- fails, fail_solana_payout returns the money. Locks the player row first, so
-- two requests at the same time cannot both pass the daily limit.
create or replace function public.lock_solana_payout(
  p_uid text,
  p_email text,
  p_wallet text,
  p_amount_sol numeric,
  p_sol_php_rate numeric,
  p_min_php numeric default 5,
  p_max_tx_sol numeric default null,
  p_daily_max_sol numeric default null,
  p_network text default 'devnet'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  wallet text := trim(coalesce(p_wallet, ''));
  php_amount numeric;
  new_balance numeric;
  new_id uuid;
  used_sol numeric;
  day_start timestamptz;
  manual_hold boolean;
begin
  if wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$' then
    raise exception 'invalid_wallet';
  end if;
  if p_amount_sol is null or p_amount_sol <= 0 then
    raise exception 'invalid_amount';
  end if;
  if p_sol_php_rate is null or p_sol_php_rate <= 0 then
    raise exception 'rate_unavailable';
  end if;
  if p_max_tx_sol is not null and p_max_tx_sol > 0 and p_amount_sol > p_max_tx_sol then
    raise exception 'max_tx_exceeded';
  end if;

  php_amount := round(p_amount_sol * p_sol_php_rate, 2);
  if php_amount < coalesce(p_min_php, 0) then
    raise exception 'minimum_withdrawal';
  end if;

  perform pg_advisory_xact_lock(hashtext('sol_payout:' || p_uid));

  if p_daily_max_sol is not null and p_daily_max_sol > 0 then
    day_start := date_trunc('day', now() at time zone 'Asia/Manila') at time zone 'Asia/Manila';
    select coalesce(sum(amount_sol), 0) into used_sol
      from public.withdrawals
     where asset = 'SOL'
       and firebase_uid = p_uid
       and status in ('processing', 'completed', 'pending', 'Pending', 'Success')
       and created_at >= day_start;
    if used_sol + p_amount_sol > p_daily_max_sol then
      raise exception 'daily_limit_exceeded';
    end if;
  end if;

  update public.balances
     set balance_php = balance_php - php_amount,
         updated_at = now()
   where firebase_uid = p_uid
     and balance_php >= php_amount
  returning balance_php into new_balance;

  if new_balance is null then
    raise exception 'insufficient_balance';
  end if;

  -- Small payouts wait 20 seconds before they are sent. Payouts of 150 PHP or
  -- more are held (send_after is null) until the admin approves them.
  manual_hold := php_amount >= 150;

  -- Any account with a security alert in the last 24 hours (fake score, fast
  -- or non-Gmail withdrawal, shared wallet or IP) is held for admin review.
  if not manual_hold and exists (
    select 1 from public.security_alerts a
     where a.firebase_uid = p_uid
       and a.created_at > now() - interval '24 hours'
  ) then
    manual_hold := true;
  end if;

  insert into public.withdrawals
    (firebase_uid, user_id, email, amount_php, payment_method, account_number,
     wallet_address, asset, amount_sol, sol_php_rate, status, payout_network,
     send_after, manual_review)
  values
    (p_uid, p_uid, p_email, php_amount, 'Solana (SOL)', wallet,
     wallet, 'SOL', p_amount_sol, p_sol_php_rate, 'pending', coalesce(p_network, 'devnet'),
     case when manual_hold then null else now() + interval '20 seconds' end,
     manual_hold)
  returning id into new_id;

  return jsonb_build_object(
    'id', new_id,
    'status', 'pending',
    'manualReview', manual_hold,
    'sendAfter', case when manual_hold then null else now() + interval '20 seconds' end,
    'amountPhp', php_amount,
    'amountSol', p_amount_sol,
    'solPhpRate', p_sol_php_rate,
    'balancePhp', new_balance
  );
end;
$$;

revoke all on function public.lock_solana_payout(text, text, text, numeric, numeric, numeric, numeric, numeric, text) from public;
revoke all on function public.lock_solana_payout(text, text, text, numeric, numeric, numeric, numeric, numeric, text) from anon, authenticated;
grant execute on function public.lock_solana_payout(text, text, text, numeric, numeric, numeric, numeric, numeric, text) to service_role;

-- Marks a `processing` row as paid and saves the transaction signature and the
-- network fee in SOL and in pesos.
drop function if exists public.complete_solana_payout(uuid, text);
create or replace function public.complete_solana_payout(
  p_id uuid,
  p_tx_signature text,
  p_fee_sol numeric default null,
  p_fee_php numeric default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_tx_signature is null or length(trim(p_tx_signature)) < 32 then
    raise exception 'invalid_signature';
  end if;

  update public.withdrawals
     set status = 'completed',
         tx_signature = trim(p_tx_signature),
         reference_number = trim(p_tx_signature),
         fee_sol = p_fee_sol,
         fee_php = p_fee_php,
         reviewed_at = now()
   where id = p_id
     and status = 'processing';

  if not found then
    raise exception 'not_processing';
  end if;
end;
$$;

revoke all on function public.complete_solana_payout(uuid, text, numeric, numeric) from public;
revoke all on function public.complete_solana_payout(uuid, text, numeric, numeric) from anon, authenticated;
grant execute on function public.complete_solana_payout(uuid, text, numeric, numeric) to service_role;

-- Marks a `processing` row as failed and returns the PHP amount to the balance.
-- Runs once per row: the row is locked and the status must be `processing`.
create or replace function public.fail_solana_payout(
  p_id uuid,
  p_error text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  req public.withdrawals%rowtype;
  clean_error text := left(coalesce(nullif(trim(p_error), ''), 'payout failed'), 500);
begin
  select * into req from public.withdrawals where id = p_id for update;
  if not found then
    raise exception 'not_found';
  end if;
  if req.status <> 'processing' then
    raise exception 'not_processing';
  end if;

  update public.balances
     set balance_php = balance_php + req.amount_php,
         updated_at = now()
   where firebase_uid = req.firebase_uid;

  update public.withdrawals
     set status = 'failed',
         payout_error = clean_error,
         admin_note = clean_error,
         reviewed_at = now()
   where id = p_id;
end;
$$;

revoke all on function public.fail_solana_payout(uuid, text) from public;
revoke all on function public.fail_solana_payout(uuid, text) from anon, authenticated;
grant execute on function public.fail_solana_payout(uuid, text) to service_role;

-- Claims SOL payouts that are due to be sent (send_after has passed). Each row
-- is locked and changed to `processing` in one step, so two workers never send
-- the same payout twice.
create or replace function public.claim_due_solana_payouts(p_limit int default 5)
returns table (
  id uuid,
  firebase_uid text,
  email text,
  wallet_address text,
  amount_php numeric,
  amount_sol numeric,
  sol_php_rate numeric,
  payout_network text
)
language plpgsql
security definer
set search_path = public
as $$
begin
  return query
  with due as (
    select w.id
      from public.withdrawals w
     where w.asset = 'SOL'
       and w.status = 'pending'
       and coalesce(w.manual_review, false) = false
       and w.send_after is not null
       and w.send_after <= now()
     order by w.send_after
     limit greatest(1, least(coalesce(p_limit, 5), 20))
     for update skip locked
  )
  update public.withdrawals w
     set status = 'processing'
    from due
   where w.id = due.id
  returning w.id, w.firebase_uid, w.email,
            coalesce(w.wallet_address, w.account_number), w.amount_php,
            w.amount_sol, w.sol_php_rate, w.payout_network;
end;
$$;

revoke all on function public.claim_due_solana_payouts(int) from public;
revoke all on function public.claim_due_solana_payouts(int) from anon, authenticated;
grant execute on function public.claim_due_solana_payouts(int) to service_role;

-- Admin approves a held SOL payout. The worker sends it on its next run.
create or replace function public.approve_solana_payout(p_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.withdrawals
     set send_after = now(),
         manual_review = false,
         admin_note = nullif(trim(coalesce(admin_note, '')), '')
   where id = p_id
     and asset = 'SOL'
     and status = 'pending';

  if not found then
    raise exception 'not_pending';
  end if;
end;
$$;

revoke all on function public.approve_solana_payout(uuid) from public;
revoke all on function public.approve_solana_payout(uuid) from anon, authenticated;
grant execute on function public.approve_solana_payout(uuid) to service_role;

-- Admin rejects a pending SOL payout and returns the money to the player.
create or replace function public.reject_solana_payout(p_id uuid, p_note text default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  req public.withdrawals%rowtype;
  clean_note text := nullif(trim(coalesce(p_note, '')), '');
begin
  select * into req from public.withdrawals where id = p_id for update;
  if not found then
    raise exception 'not_found';
  end if;
  if req.asset <> 'SOL' or req.status <> 'pending' then
    raise exception 'not_pending';
  end if;

  update public.balances
     set balance_php = balance_php + req.amount_php,
         updated_at = now()
   where firebase_uid = req.firebase_uid;

  update public.withdrawals
     set status = 'Rejected',
         admin_note = coalesce(clean_note, 'Rejected by admin'),
         reviewed_at = now()
   where id = p_id;
end;
$$;

revoke all on function public.reject_solana_payout(uuid, text) from public;
revoke all on function public.reject_solana_payout(uuid, text) from anon, authenticated;
grant execute on function public.reject_solana_payout(uuid, text) to service_role;

-- ============================================================================
-- Support concerns (tickets) from the AI chat
-- The ai-chat Edge Function creates a ticket after the player gives their
-- name, account email and concern. The admin panel marks it as done, and the
-- player gets a message in the notification bell.
-- ============================================================================

create table if not exists public.support_tickets (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  email text not null,
  concern text not null,
  account_email text,
  status text not null default 'open' check (status in ('open', 'done')),
  admin_note text,
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);

create index if not exists support_tickets_status_created_idx
  on public.support_tickets (status, created_at desc);
alter table public.support_tickets
  add column if not exists account_email text;

create index if not exists support_tickets_email_idx
  on public.support_tickets (email, created_at desc);
create index if not exists support_tickets_account_email_idx
  on public.support_tickets (account_email, created_at desc);

alter table public.support_tickets enable row level security;


-- ============================================================================
-- Access logging (IP + country) and security alerts
-- Added: captures the IP/country of each player and withdrawal, and raises
-- alerts in the admin panel for suspicious activity.
-- ============================================================================
-- Access logging: IP and country per player + per withdrawal
alter table public.balances
  add column if not exists signup_ip text,
  add column if not exists signup_country text,
  add column if not exists last_ip text,
  add column if not exists last_country text;

alter table public.withdrawals
  add column if not exists ip_address text,
  add column if not exists country text;

create table if not exists public.security_alerts (
  id uuid primary key default gen_random_uuid(),
  kind text not null,
  severity text not null default 'warning',
  title text not null,
  message text not null,
  firebase_uid text,
  email text,
  ip_address text,
  country text,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  read_at timestamptz
);
alter table public.security_alerts enable row level security;
revoke all on table public.security_alerts from anon, authenticated;
create index if not exists security_alerts_created_idx on public.security_alerts (created_at desc);
create index if not exists security_alerts_unread_idx on public.security_alerts (read_at) where read_at is null;

create or replace function public.create_security_alert(
  p_kind text, p_title text, p_message text,
  p_uid text default null, p_email text default null,
  p_ip text default null, p_country text default null,
  p_details jsonb default '{}'::jsonb, p_severity text default 'warning'
) returns uuid
language plpgsql security definer set search_path = public as $$
declare new_id uuid;
begin
  if p_kind is null or length(trim(p_kind)) = 0 then return null; end if;
  -- One alert per kind and account per hour, so a repeated action does not spam.
  if exists (
    select 1 from public.security_alerts
     where kind = p_kind
       and coalesce(firebase_uid, '') = coalesce(p_uid, '')
       and created_at > now() - interval '1 hour'
  ) then
    return null;
  end if;
  insert into public.security_alerts (kind, severity, title, message, firebase_uid, email, ip_address, country, details)
  values (p_kind, coalesce(nullif(p_severity, ''), 'warning'), coalesce(p_title, 'Security alert'), coalesce(p_message, ''), p_uid, p_email, p_ip, p_country, coalesce(p_details, '{}'::jsonb))
  returning id into new_id;
  return new_id;
end $$;
revoke all on function public.create_security_alert(text,text,text,text,text,text,text,jsonb,text) from public;
revoke all on function public.create_security_alert(text,text,text,text,text,text,text,jsonb,text) from anon, authenticated;
grant execute on function public.create_security_alert(text,text,text,text,text,text,text,jsonb,text) to service_role;

create or replace function public.touch_user_access(p_uid text, p_ip text, p_country text)
returns void language plpgsql security definer set search_path = public as $$
declare
  clean_ip text := nullif(trim(coalesce(p_ip, '')), '');
  clean_country text := nullif(upper(trim(coalesce(p_country, ''))), '');
  others integer := 0;
  row_email text;
begin
  update public.balances
     set last_ip = coalesce(clean_ip, last_ip),
         last_country = coalesce(clean_country, last_country),
         signup_ip = coalesce(signup_ip, clean_ip),
         signup_country = coalesce(signup_country, clean_country),
         last_seen_at = now(),
         updated_at = now()
   where firebase_uid = p_uid
   returning email into row_email;

  if clean_ip is not null then
    select count(distinct firebase_uid) into others
      from public.balances
     where last_ip = clean_ip
       and firebase_uid <> p_uid
       and updated_at > now() - interval '24 hours';
    if others >= 3 then
      perform public.create_security_alert(
        'shared_ip',
        'Many accounts share one IP address',
        format('%s accounts used IP %s in the last 24 hours (latest: %s).', others + 1, clean_ip, coalesce(row_email, p_uid)),
        p_uid, row_email, clean_ip, clean_country,
        jsonb_build_object('accounts_on_ip', others + 1),
        'warning'
      );
    end if;
  end if;
end $$;
revoke all on function public.touch_user_access(text,text,text) from public;
revoke all on function public.touch_user_access(text,text,text) from anon, authenticated;
grant execute on function public.touch_user_access(text,text,text) to service_role;

-- Alerts for new accounts that are not @gmail.com.
create or replace function public.security_alert_on_balance_insert()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if lower(coalesce(new.email, '')) !~ '^[^\s@]+@gmail\.com$' then
    perform public.create_security_alert(
      'non_gmail_account', 'Non-Gmail account',
      format('Account %s is not a @gmail.com address.', coalesce(new.email, new.firebase_uid)),
      new.firebase_uid, new.email, new.signup_ip, new.signup_country,
      jsonb_build_object('total_points', new.total_points, 'balance_php', new.balance_php), 'high');
  end if;
  return new;
end $$;
drop trigger if exists security_alert_balance_insert on public.balances;
create trigger security_alert_balance_insert after insert on public.balances
for each row execute function public.security_alert_on_balance_insert();

-- Alerts for suspicious withdrawals.
create or replace function public.security_alert_on_withdrawal()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  b record;
  wallet_accounts integer := 0;
  alert_country text;
begin
  select email, notifications_read_at, last_ip, last_country
    into b from public.balances where firebase_uid = new.firebase_uid;
  alert_country := coalesce(nullif(new.country, ''), b.last_country);
  if lower(coalesce(b.email, new.email, '')) !~ '^[^\s@]+@gmail\.com$' then
    perform public.create_security_alert('non_gmail_withdrawal', 'Non-Gmail withdrawal request',
      format('Withdrawal of ₱%s requested by %s, which is not a @gmail.com address.', new.amount_php, coalesce(b.email, new.email, new.firebase_uid)),
      new.firebase_uid, coalesce(b.email, new.email), coalesce(new.ip_address, b.last_ip), alert_country,
      jsonb_build_object('withdrawal_id', new.id, 'amount_php', new.amount_php, 'method', new.payment_method, 'status', new.status), 'high');
  end if;
  if b.notifications_read_at is not null and b.notifications_read_at > now() - interval '15 minutes' then
    perform public.create_security_alert('fast_withdrawal', 'Withdrawal right after signup',
      format('Withdrawal of ₱%s requested within 15 minutes after the account first appeared (%s).', new.amount_php, coalesce(b.email, new.email, new.firebase_uid)),
      new.firebase_uid, coalesce(b.email, new.email), coalesce(new.ip_address, b.last_ip), alert_country,
      jsonb_build_object('withdrawal_id', new.id, 'amount_php', new.amount_php, 'method', new.payment_method, 'status', new.status), 'high');
  end if;
  if coalesce(new.amount_php, 0) >= 150 then
    perform public.create_security_alert('large_withdrawal', 'Large withdrawal request',
      format('Withdrawal of ₱%s by %s.', new.amount_php, coalesce(b.email, new.email, new.firebase_uid)),
      new.firebase_uid, coalesce(b.email, new.email), coalesce(new.ip_address, b.last_ip), alert_country,
      jsonb_build_object('withdrawal_id', new.id, 'amount_php', new.amount_php, 'method', new.payment_method), 'warning');
  end if;
  if coalesce(new.wallet_address, '') <> '' then
    select count(distinct firebase_uid) into wallet_accounts from public.withdrawals
      where wallet_address = new.wallet_address and firebase_uid <> new.firebase_uid;
    if wallet_accounts >= 1 then
      perform public.create_security_alert('shared_wallet', 'Same wallet used by another account',
        format('Wallet %s was also used by %s other account(s).', new.wallet_address, wallet_accounts),
        new.firebase_uid, coalesce(b.email, new.email), coalesce(new.ip_address, b.last_ip), alert_country,
        jsonb_build_object('withdrawal_id', new.id, 'wallet_address', new.wallet_address, 'other_accounts', wallet_accounts), 'high');
    end if;
  end if;
  return new;
end $$;
drop trigger if exists security_alert_withdrawal on public.withdrawals;
create trigger security_alert_withdrawal after insert on public.withdrawals
for each row execute function public.security_alert_on_withdrawal();

-- Alerts for rapid high-score rewards (possible bot/script).
create or replace function public.security_alert_on_reward()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  recent integer := 0;
  row_email text;
begin
  if coalesce(new.points, 0) >= 1500 then
    select count(*) into recent from public.reward_credits
      where firebase_uid = new.firebase_uid and points >= 1500 and created_at > now() - interval '2 minutes';
    if recent >= 2 then
      select email into row_email from public.balances where firebase_uid = new.firebase_uid;
      perform public.create_security_alert('rapid_high_rewards', 'Fast high-score rewards',
        format('%s high-score rewards in 2 minutes for %s. Possible script or automated play.', recent, coalesce(row_email, new.firebase_uid)),
        new.firebase_uid, row_email, null, null,
        jsonb_build_object('recent_rewards', recent, 'game', new.game, 'points', new.points, 'amount_php', new.amount_php), 'high');
    end if;
  end if;
  return new;
end $$;
drop trigger if exists security_alert_reward on public.reward_credits;
create trigger security_alert_reward after insert on public.reward_credits
for each row execute function public.security_alert_on_reward();

-- ============================================================================
-- Security hardening (Dec 31, 2026)
-- Only the server (service role) may read or write platform tables and call
-- the data functions. The browser only talks to the Edge Functions, so the
-- public anon key can no longer touch balances, scores, or withdrawals.
-- ============================================================================

revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
revoke all on all functions in schema public from anon, authenticated;

-- Future tables and functions created by postgres start locked as well.
alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;
alter default privileges in schema public revoke all on functions from anon, authenticated;
-- ============================================================================
-- Blocklist for removed non-Gmail accounts (Dec 31, 2026)
-- Only @gmail.com accounts are allowed. Listed emails and wallets cannot
-- register, earn, or withdraw.
-- ============================================================================
create table if not exists public.blocked_emails (
  email text primary key,
  reason text,
  created_at timestamptz not null default now()
);
create table if not exists public.blocked_wallets (
  wallet text primary key,
  reason text,
  created_at timestamptz not null default now()
);
alter table public.blocked_emails enable row level security;
alter table public.blocked_wallets enable row level security;
revoke all on public.blocked_emails from anon, authenticated;
revoke all on public.blocked_wallets from anon, authenticated;

create or replace function public.is_blocked_email(p_email text)
returns boolean language sql stable security definer set search_path = public as $$
  select lower(trim(coalesce(p_email, ''))) !~ '^[^\s@]+@gmail\.com$'
      or exists (
        select 1 from public.blocked_emails b
         where b.email = lower(trim(coalesce(p_email, '')))
      );
$$;

create or replace function public.is_blocked_wallet(p_wallet text)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.blocked_wallets b
     where b.wallet = trim(coalesce(p_wallet, ''))
  );
$$;

revoke all on function public.is_blocked_email(text) from public, anon, authenticated;
revoke all on function public.is_blocked_wallet(text) from public, anon, authenticated;

create or replace function public.register_platform_user(p_uid text, p_email text, p_verified boolean default false, p_referral_code text default null)
returns numeric
language plpgsql security definer set search_path = public as $$
declare
  current_balance numeric;
  existed boolean;
  referrer_uid text;
  my_code text;
begin
  if public.is_blocked_email(p_email) then
    raise exception 'account_blocked';
  end if;

  select exists(select 1 from public.balances where firebase_uid = p_uid) into existed;
  my_code := 'PX' || upper(substr(md5(p_uid), 1, 8));

  if not existed and p_referral_code is not null and length(trim(p_referral_code)) > 0 then
    select firebase_uid into referrer_uid
      from public.balances
     where referral_code = upper(trim(p_referral_code))
       and firebase_uid <> p_uid
     limit 1;
  end if;

  insert into public.balances (firebase_uid, email, balance_php, total_points, email_verified, welcome_bonus_paid, referral_code, referred_by, last_seen_at, updated_at)
  values (p_uid, p_email, 0, 0, coalesce(p_verified, false), false, my_code, referrer_uid, now(), now())
  on conflict (firebase_uid) do update
    set email = coalesce(excluded.email, public.balances.email),
        email_verified = public.balances.email_verified or excluded.email_verified,
        referral_code = coalesce(public.balances.referral_code, excluded.referral_code),
        last_seen_at = now(),
        updated_at = now();

  if referrer_uid is not null then
    insert into public.referrals (referrer_uid, referred_uid, referred_email, bonus_php, status)
    values (referrer_uid, p_uid, p_email, 2, 'Pending')
    on conflict (referred_uid) do nothing;
  end if;

  select balance_php into current_balance
    from public.balances
    where firebase_uid = p_uid;

  return coalesce(current_balance, 0);
end;
$$;

create or replace function public.grant_welcome_bonus(p_uid text, p_email text, p_verified boolean default true)
returns numeric
language plpgsql security definer set search_path = public as $$
declare
  current_balance numeric;
begin
  if public.is_blocked_email(p_email) then
    raise exception 'account_blocked';
  end if;

  insert into public.balances (firebase_uid, email, balance_php, total_points, email_verified, welcome_bonus_paid, referral_code, last_seen_at, updated_at)
  values (p_uid, p_email, 0, 0, coalesce(p_verified, true), false,
          'PX' || upper(substr(md5(p_uid), 1, 8)), now(), now())
  on conflict (firebase_uid) do update
    set email = coalesce(excluded.email, public.balances.email),
        email_verified = public.balances.email_verified or excluded.email_verified,
        referral_code = coalesce(public.balances.referral_code, excluded.referral_code),
        last_seen_at = now(),
        updated_at = now();

  perform public.pay_referral_if_eligible(p_uid);

  select balance_php into current_balance
    from public.balances
    where firebase_uid = p_uid;

  return coalesce(current_balance, 0);
end;
$$;

create or replace function public.credit_balance(p_uid text, p_email text, p_amount numeric, p_points integer)
returns numeric
language plpgsql security definer set search_path = public as $$
declare
  new_balance numeric;
begin
  if public.is_blocked_email(p_email) then
    raise exception 'account_blocked';
  end if;

  insert into public.balances (firebase_uid, email, balance_php, total_points, updated_at)
  values (p_uid, p_email, greatest(p_amount, 0), greatest(p_points, 0), now())
  on conflict (firebase_uid) do update
    set balance_php = public.balances.balance_php + greatest(p_amount, 0),
        total_points = public.balances.total_points + greatest(p_points, 0),
        email = coalesce(excluded.email, public.balances.email),
        updated_at = now()
  returning balance_php into new_balance;

  return new_balance;
end;
$$;

create or replace function public.credit_balance_once(p_uid text, p_email text, p_reward_id text, p_amount numeric, p_points integer, p_game text default null)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  inserted_id text;
  new_balance numeric;
begin
  if public.is_blocked_email(p_email) then
    raise exception 'account_blocked';
  end if;

  insert into public.reward_credits (reward_id, firebase_uid, game, points, amount_php)
  values (p_reward_id, p_uid, p_game, greatest(p_points, 0), greatest(p_amount, 0))
  on conflict (reward_id) do nothing
  returning reward_id into inserted_id;

  if inserted_id is not null then
    insert into public.balances (firebase_uid, email, balance_php, total_points, updated_at)
    values (p_uid, p_email, greatest(p_amount, 0), greatest(p_points, 0), now())
    on conflict (firebase_uid) do update
      set balance_php = public.balances.balance_php + greatest(p_amount, 0),
          total_points = public.balances.total_points + greatest(p_points, 0),
          email = coalesce(excluded.email, public.balances.email),
          updated_at = now()
    returning balance_php into new_balance;

    return jsonb_build_object('balancePhp', new_balance, 'credited', true);
  end if;

  select balance_php into new_balance from public.balances where firebase_uid = p_uid;
  return jsonb_build_object('balancePhp', coalesce(new_balance, 0), 'credited', false);
end;
$$;

create or replace function public.request_withdrawal(p_uid text, p_email text, p_amount numeric, p_method text, p_account text, p_sol_amount numeric default null, p_sol_php_rate numeric default null)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  new_id uuid;
  new_balance numeric;
  wallet text := trim(coalesce(p_account, ''));
begin
  if public.is_blocked_email(p_email) then
    raise exception 'account_blocked';
  end if;
  if public.is_blocked_wallet(wallet) then
    raise exception 'wallet_blocked';
  end if;
  if p_amount is null or p_amount < 5 then
    raise exception 'minimum_withdrawal';
  end if;
  if p_method not in ('GCash', 'Maya', 'Bank Transfer', 'Solana (SOL)') then
    raise exception 'invalid_method';
  end if;
  if p_method = 'Solana (SOL)' then
    if wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$' then
      raise exception 'invalid_wallet';
    end if;
    if p_sol_amount is null or p_sol_amount <= 0 or p_sol_php_rate is null or p_sol_php_rate <= 0 then
      raise exception 'invalid_amount';
    end if;
  else
    if length(wallet) < 5 or length(wallet) > 40 then
      raise exception 'invalid_account';
    end if;
  end if;

  update public.balances
    set balance_php = balance_php - p_amount,
        updated_at = now()
    where firebase_uid = p_uid
      and balance_php >= p_amount
    returning balance_php into new_balance;

  if new_balance is null then
    raise exception 'insufficient_balance';
  end if;

  insert into public.withdrawals
    (firebase_uid, user_id, email, amount_php, payment_method, account_number,
     wallet_address, asset, amount_sol, sol_php_rate, payout_network)
  values
    (p_uid, p_uid, p_email, p_amount, p_method, wallet,
     case when p_method = 'Solana (SOL)' then wallet else null end,
     case when p_method = 'Solana (SOL)' then 'SOL' else 'PHP' end,
     case when p_method = 'Solana (SOL)' then p_sol_amount else null end,
     case when p_method = 'Solana (SOL)' then p_sol_php_rate else null end,
     case when p_method = 'Solana (SOL)' then 'devnet' else null end)
  returning id into new_id;

  return new_id;
end;
$$;

create or replace function public.lock_solana_payout(p_uid text, p_email text, p_wallet text, p_amount_sol numeric, p_sol_php_rate numeric, p_min_php numeric default 5, p_max_tx_sol numeric default null, p_daily_max_sol numeric default null, p_network text default 'devnet')
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  wallet text := trim(coalesce(p_wallet, ''));
  php_amount numeric;
  new_balance numeric;
  new_id uuid;
  used_sol numeric;
  day_start timestamptz;
  manual_hold boolean;
begin
  if public.is_blocked_email(p_email) then
    raise exception 'account_blocked';
  end if;
  if public.is_blocked_wallet(wallet) then
    raise exception 'wallet_blocked';
  end if;
  if wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$' then
    raise exception 'invalid_wallet';
  end if;
  if p_amount_sol is null or p_amount_sol <= 0 then
    raise exception 'invalid_amount';
  end if;
  if p_sol_php_rate is null or p_sol_php_rate <= 0 then
    raise exception 'rate_unavailable';
  end if;
  if p_max_tx_sol is not null and p_max_tx_sol > 0 and p_amount_sol > p_max_tx_sol then
    raise exception 'max_tx_exceeded';
  end if;

  php_amount := round(p_amount_sol * p_sol_php_rate, 2);
  if php_amount < coalesce(p_min_php, 0) then
    raise exception 'minimum_withdrawal';
  end if;

  perform pg_advisory_xact_lock(hashtext('sol_payout:' || p_uid));

  if p_daily_max_sol is not null and p_daily_max_sol > 0 then
    day_start := date_trunc('day', now() at time zone 'Asia/Manila') at time zone 'Asia/Manila';
    select coalesce(sum(amount_sol), 0) into used_sol
      from public.withdrawals
     where asset = 'SOL'
       and firebase_uid = p_uid
       and status in ('processing', 'completed', 'pending', 'Pending', 'Success')
       and created_at >= day_start;
    if used_sol + p_amount_sol > p_daily_max_sol then
      raise exception 'daily_limit_exceeded';
    end if;
  end if;

  update public.balances
     set balance_php = balance_php - php_amount,
         updated_at = now()
   where firebase_uid = p_uid
     and balance_php >= php_amount
  returning balance_php into new_balance;

  if new_balance is null then
    raise exception 'insufficient_balance';
  end if;

  manual_hold := php_amount >= 150;

  if not manual_hold and exists (
    select 1 from public.security_alerts a
     where a.firebase_uid = p_uid
       and a.created_at > now() - interval '24 hours'
  ) then
    manual_hold := true;
  end if;

  insert into public.withdrawals
    (firebase_uid, user_id, email, amount_php, payment_method, account_number,
     wallet_address, asset, amount_sol, sol_php_rate, status, payout_network,
     send_after, manual_review)
  values
    (p_uid, p_uid, p_email, php_amount, 'Solana (SOL)', wallet,
     wallet, 'SOL', p_amount_sol, p_sol_php_rate, 'pending', coalesce(p_network, 'devnet'),
     case when manual_hold then null else now() + interval '20 seconds' end,
     manual_hold)
  returning id into new_id;

  return jsonb_build_object(
    'id', new_id,
    'status', 'pending',
    'manualReview', manual_hold,
    'sendAfter', case when manual_hold then null else now() + interval '20 seconds' end,
    'amountPhp', php_amount,
    'amountSol', p_amount_sol,
    'solPhpRate', p_sol_php_rate,
    'balancePhp', new_balance
  );
end;
$$;

create or replace function public.claim_due_solana_payouts(p_limit integer default 5)
returns table(id uuid, firebase_uid text, email text, wallet_address text, amount_php numeric, amount_sol numeric, sol_php_rate numeric, payout_network text)
language plpgsql security definer set search_path = public as $$
begin
  return query
  with due as (
    select w.id
      from public.withdrawals w
     where w.asset = 'SOL'
       and w.status = 'pending'
       and coalesce(w.manual_review, false) = false
       and w.send_after is not null
       and w.send_after <= now()
       and not public.is_blocked_email(w.email)
       and not public.is_blocked_wallet(coalesce(w.wallet_address, w.account_number))
     order by w.send_after
     limit greatest(1, least(coalesce(p_limit, 5), 20))
     for update skip locked
  )
  update public.withdrawals w
     set status = 'processing'
    from due
   where w.id = due.id
  returning w.id, w.firebase_uid, w.email,
            coalesce(w.wallet_address, w.account_number), w.amount_php,
            w.amount_sol, w.sol_php_rate, w.payout_network;
end;
$$;

create or replace function public.approve_solana_payout(p_id uuid)
returns void
language plpgsql security definer set search_path = public as $$
begin
  if exists (
    select 1 from public.withdrawals w
     where w.id = p_id
       and (public.is_blocked_email(w.email) or public.is_blocked_wallet(coalesce(w.wallet_address, w.account_number)))
  ) then
    raise exception 'account_blocked';
  end if;

  update public.withdrawals
     set send_after = now(),
         manual_review = false,
         admin_note = nullif(trim(coalesce(admin_note, '')), '')
   where id = p_id
     and asset = 'SOL'
     and status = 'pending';

  if not found then
    raise exception 'not_pending';
  end if;
end;
$$;

-- Server-only functions stay locked for anon/authenticated.
revoke all on all functions in schema public from anon, authenticated;

-- ============================================================================
-- Security hardening 2 (Jan 1, 2027)
-- Referral anti-farming: no bonus when the invited account and the referrer
-- used the same IP address, and at most 10 paid referrals per referrer in 24h.
-- A held referral stays Pending and raises a security alert for the admin.
-- ============================================================================
create or replace function public.pay_referral_if_eligible(p_uid text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  referral_bonus constant numeric := 2;
  v_referrer_uid text;
  v_eligible boolean;
  v_ref_email text;
  v_ref_ip text;
  v_referred_email text;
  v_referred_ip text;
  v_paid_today integer := 0;
begin
  select b.referred_by,
         b.email,
         coalesce(b.email_verified, false)
           and (b.app_downloaded_at is not null or b.app_login_at is not null),
         nullif(trim(coalesce(b.signup_ip, b.last_ip, '')), '')
    into v_referrer_uid, v_referred_email, v_eligible, v_referred_ip
    from public.balances b
   where b.firebase_uid = p_uid;

  if v_referrer_uid is null or coalesce(v_eligible, false) is not true then
    return false;
  end if;

  select b.email,
         nullif(trim(coalesce(b.signup_ip, b.last_ip, '')), '')
    into v_ref_email, v_ref_ip
    from public.balances b
   where b.firebase_uid = v_referrer_uid;

  if v_referred_ip is not null and v_ref_ip is not null and v_referred_ip = v_ref_ip then
    perform public.create_security_alert(
      'referral_same_ip',
      'Referral bonus held: same IP address',
      format('Referral bonus for %s was held because the invited account %s used the same IP %s as the referrer.',
        coalesce(v_ref_email, v_referrer_uid), coalesce(v_referred_email, p_uid), v_ref_ip),
      v_referrer_uid, v_ref_email, v_ref_ip, null,
      jsonb_build_object('referred_uid', p_uid, 'referred_email', v_referred_email, 'ip', v_ref_ip),
      'high');
    return false;
  end if;

  select count(*) into v_paid_today
    from public.referrals r
   where r.referrer_uid = v_referrer_uid
     and r.status = 'Success'
     and r.paid_at > now() - interval '24 hours';
  if v_paid_today >= 10 then
    perform public.create_security_alert(
      'referral_limit',
      'Referral bonus held: daily limit',
      format('Referral bonus for %s was held because the referrer already got %s paid referrals in 24 hours.',
        coalesce(v_referred_email, p_uid), v_paid_today),
      v_referrer_uid, v_ref_email, v_ref_ip, null,
      jsonb_build_object('referred_uid', p_uid, 'paid_today', v_paid_today),
      'high');
    return false;
  end if;

  update public.referrals
     set status = 'Success', paid_at = now()
   where referred_uid = p_uid and status = 'Pending';
  if not found then
    return false;
  end if;

  update public.balances
     set balance_php = balance_php + referral_bonus,
         updated_at = now()
   where firebase_uid = v_referrer_uid;
  return true;
end;
$$;

revoke all on function public.pay_referral_if_eligible(text) from public;
revoke all on function public.pay_referral_if_eligible(text) from anon, authenticated;

-- The payout worker (auto-payout-solana, action process_pending) now needs the
-- header x-internal-key. After deploying the function, run this in SQL Editor
-- with your service role key in place of <SERVICE_ROLE_KEY> so the 20-second
-- payout job keeps working:
--
--   select cron.unschedule('process-sol-payouts');
--   select cron.schedule('process-sol-payouts', '20 seconds', $job$
--     select net.http_post(
--       url := 'https://lfvsxfwwhmvqisyrvczw.supabase.co/functions/v1/auto-payout-solana',
--       headers := jsonb_build_object(
--         'Content-Type', 'application/json',
--         'x-internal-key', '<SERVICE_ROLE_KEY>'
--       ),
--       body := '{"action":"process_pending"}'::jsonb,
--       timeout_milliseconds := 120000
--     );
--   $job$);
