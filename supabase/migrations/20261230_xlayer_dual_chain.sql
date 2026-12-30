-- ============================================================================
-- Dual payment chains: Solana (existing) + OKX X Layer (EVM).
--
-- Each match is on exactly one chain. A pot never mixes Solana and X Layer
-- tokens. Solana comparisons stay CASE-SENSITIVE (base58). X Layer comparisons
-- are CASE-INSENSITIVE (0x hex). Existing rows backfill to chain = 'solana',
-- so a deployment that has not configured X Layer keeps today's behaviour.
--
-- Room caps stay 20 per mode PER CHAIN, and the player cap applies per chain,
-- so enabling X Layer does not shrink Solana capacity.
--
-- Safe to run on an existing database. Kept in sync with fresh_setup.sql.
-- ============================================================================

begin;

-- --- Chain dimension --------------------------------------------------------

alter table public.matches
  add column if not exists chain text not null default 'solana';

alter table public.matches
  drop constraint if exists matches_chain_check;
alter table public.matches
  add constraint matches_chain_check check (chain in ('solana', 'xlayer'));

update public.matches set chain = 'solana' where chain is null or chain = '';

alter table public.match_players
  add column if not exists chain text not null default 'solana';

update public.match_players mp
set chain = coalesce(m.chain, 'solana')
from public.matches m
where m.id = mp.match_id
  and (mp.chain is null or mp.chain = '' or mp.chain = 'solana');

alter table public.match_players
  drop constraint if exists match_players_chain_check;
alter table public.match_players
  add constraint match_players_chain_check check (chain in ('solana', 'xlayer'));

alter table public.consumed_deposits
  add column if not exists chain text not null default 'solana';

alter table public.consumed_deposits
  drop constraint if exists consumed_deposits_chain_check;
alter table public.consumed_deposits
  add constraint consumed_deposits_chain_check check (chain in ('solana', 'xlayer'));

alter table public.payouts
  add column if not exists chain text not null default 'solana';

alter table public.payouts
  drop constraint if exists payouts_chain_check;
alter table public.payouts
  add constraint payouts_chain_check check (chain in ('solana', 'xlayer'));

alter table public.profiles
  add column if not exists chain text not null default 'solana';

alter table public.profiles
  drop constraint if exists profiles_chain_check;
alter table public.profiles
  add constraint profiles_chain_check check (chain in ('solana', 'xlayer'));

-- Wallet links per chain. A Solana sign-in and an X Layer sign-in are separate
-- Supabase users today (SIWS vs SIWE), but the link is recorded so a profile
-- can show which chain wallet it belongs to.
create table if not exists public.profile_wallets (
  user_id        uuid not null references public.profiles(user_id) on delete cascade,
  chain          text not null check (chain in ('solana', 'xlayer')),
  wallet_address text not null,
  updated_at     timestamptz not null default timezone('utc', now()),
  primary key (user_id, chain)
);
alter table public.profile_wallets enable row level security;
drop policy if exists profile_wallets_select_own on public.profile_wallets;
create policy profile_wallets_select_own on public.profile_wallets
  for select to authenticated
  using (user_id = auth.uid());
revoke all on public.profile_wallets from anon, authenticated;
grant select on public.profile_wallets to authenticated;

-- Deposit uniqueness is per chain. Solana signatures stay case-sensitive
-- (exact PK). X Layer hashes are stored lowercased; the partial lower() index
-- is belt-and-braces if a mixed-case hash ever lands.
alter table public.consumed_deposits drop constraint if exists consumed_deposits_pkey;
alter table public.consumed_deposits
  add constraint consumed_deposits_pkey primary key (chain, deposit_tx);

alter table public.match_players drop constraint if exists match_players_deposit_tx_key;
drop index if exists public.match_players_deposit_tx_key;
create unique index if not exists match_players_chain_deposit_tx_key
  on public.match_players (chain, deposit_tx)
  where deposit_tx is not null;

create unique index if not exists consumed_deposits_xlayer_tx_lower
  on public.consumed_deposits (lower(deposit_tx))
  where chain = 'xlayer';

create unique index if not exists match_players_xlayer_deposit_tx_lower
  on public.match_players (lower(deposit_tx))
  where chain = 'xlayer' and deposit_tx is not null;

create index if not exists idx_matches_chain_status_size
  on public.matches (chain, status, max_players);

-- --- Address helpers --------------------------------------------------------

create or replace function public.chain_bare_addr(p_addr text)
returns text
language sql
immutable
as $$
  select regexp_replace(coalesce(trim(p_addr), ''), '^.*:', '');
$$;

create or replace function public.chain_norm_addr(p_chain text, p_addr text)
returns text
language sql
immutable
as $$
  select case
    when p_chain = 'xlayer' then lower(public.chain_bare_addr(p_addr))
    else public.chain_bare_addr(p_addr)
  end;
$$;

create or replace function public.chain_norm_tx(p_chain text, p_tx text)
returns text
language sql
immutable
as $$
  select case
    when p_chain = 'xlayer' then lower(trim(coalesce(p_tx, '')))
    else trim(coalesce(p_tx, ''))
  end;
$$;

create or replace function public.normalize_chain(p_chain text)
returns text
language sql
immutable
as $$
  select case lower(trim(coalesce(p_chain, 'solana')))
    when 'xlayer' then 'xlayer'
    when 'solana' then 'solana'
    when '' then 'solana'
    else null
  end;
$$;

-- --- Capacity reads, scoped to one chain ------------------------------------
-- No-arg callers (today's Solana client) keep seeing Solana-only counts.

drop function if exists public.pvp_capacity();
create or replace function public.pvp_capacity(p_chain text default 'solana')
returns jsonb
language sql
security definer
set search_path = public
stable
as $$
  select jsonb_build_object(
    'active', (select count(*) from public.match_players mp
               join public.matches m on m.id = mp.match_id
               where m.status in ('waiting', 'active')
                 and m.chain = coalesce(public.normalize_chain(p_chain), 'solana')),
    'cap',    public.pvp_capacity_cap(),
    'rooms_per_mode', 20,
    'chain',  coalesce(public.normalize_chain(p_chain), 'solana'),
    'rooms_2', (select count(*) from public.matches
                where status in ('waiting', 'active') and max_players = 2
                  and chain = coalesce(public.normalize_chain(p_chain), 'solana')),
    'rooms_5', (select count(*) from public.matches
                where status in ('waiting', 'active') and max_players = 5
                  and chain = coalesce(public.normalize_chain(p_chain), 'solana'))
  );
$$;
grant execute on function public.pvp_capacity(text) to authenticated, anon;

drop function if exists public.pvp_waiting_counts();
create or replace function public.pvp_waiting_counts(p_chain text default 'solana')
returns jsonb
language sql
security definer
set search_path = public
stable
as $$
  select coalesce(jsonb_object_agg(sz::text, cnt), '{}'::jsonb)
  from (
    select m.max_players as sz, count(mp.user_id) as cnt
    from public.matches m
    join public.match_players mp on mp.match_id = m.id
    where m.status = 'waiting'
      and m.chain = coalesce(public.normalize_chain(p_chain), 'solana')
    group by m.max_players
  ) s;
$$;
grant execute on function public.pvp_waiting_counts(text) to authenticated, anon;

-- --- join_pvp_match ---------------------------------------------------------
-- Drop the previous 8-arg signature so callers cannot hit the Solana-only body.

drop function if exists public.join_pvp_match(uuid, smallint, text, text, text, text, int, text);

create or replace function public.join_pvp_match(
  p_user_id        uuid,
  p_max_players    smallint default 2,
  p_deposit_tx     text     default null,
  p_display_name   text     default null,
  p_deposit_wallet text     default null,
  p_token_address  text     default null,
  p_chain_id       int      default null,
  p_escrow_wallet  text     default null,
  p_chain          text     default 'solana'
)
returns jsonb
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  v_uid          uuid     := p_user_id;
  v_name         text;
  v_requested    text;
  v_login_wallet text;
  v_size         smallint := coalesce(p_max_players, 2);
  v_match_id     uuid;
  v_seat         smallint;
  v_count        smallint;
  v_status       text;
  v_existing     record;
  v_deposit_tx   text;
  v_fee          int;
  v_share        int;
  v_dur          int;
  v_rooms        int;
  v_chain        text := public.normalize_chain(p_chain);
  v_token        text;
  v_escrow       text;
  v_login_cmp    text;
  v_deposit_cmp  text;
  c_entry_fee    constant bigint := 10000;
  c_rooms_per_mode constant int := 20;
begin
  if v_uid is null then
    raise exception 'not_authenticated';
  end if;

  if public.is_banned(v_uid) then
    raise exception 'banned: this account is banned from play';
  end if;

  if v_chain is null then
    raise exception 'invalid_chain: must be solana or xlayer';
  end if;

  if p_deposit_tx is null or trim(p_deposit_tx) = '' then
    raise exception 'deposit_tx_required';
  end if;

  if p_deposit_wallet is null or trim(p_deposit_wallet) = '' then
    raise exception 'deposit_wallet_required';
  end if;

  if v_size not in (2, 5) then
    raise exception 'invalid_max_players: must be 2 or 5';
  end if;

  -- Solana signatures stay exact. X Layer hashes are stored lowercased.
  v_deposit_tx := public.chain_norm_tx(v_chain, p_deposit_tx);
  v_token  := public.chain_norm_addr(v_chain, p_token_address);
  v_escrow := public.chain_norm_addr(v_chain, p_escrow_wallet);

  perform pg_advisory_xact_lock(hashtext('fight10_join_user:' || v_uid::text));

  v_requested := nullif(trim(p_display_name), '');
  if v_requested is not null and exists (
       select 1 from public.profiles
       where lower(display_name) = lower(v_requested) and user_id <> v_uid
     ) then
    v_requested := null;
  end if;

  begin
    insert into public.profiles as p (user_id, display_name, wallet_address, chain)
    values (
      v_uid,
      coalesce(v_requested, public.generate_unique_username()),
      (select provider_id from auth.identities
         where user_id = v_uid
         order by coalesce(last_sign_in_at, created_at) desc
         limit 1),
      v_chain
    )
    on conflict (user_id) do update
    set display_name   = coalesce(v_requested, p.display_name),
        wallet_address = coalesce(excluded.wallet_address, p.wallet_address),
        chain          = v_chain
    where p.user_id = v_uid
    returning display_name, wallet_address into v_name, v_login_wallet;
  exception when unique_violation then
    insert into public.profiles as p (user_id, display_name, wallet_address, chain)
    values (
      v_uid,
      public.generate_unique_username(),
      (select provider_id from auth.identities
         where user_id = v_uid
         order by coalesce(last_sign_in_at, created_at) desc
         limit 1),
      v_chain
    )
    on conflict (user_id) do update
    set wallet_address = coalesce(excluded.wallet_address, p.wallet_address),
        chain          = v_chain
    where p.user_id = v_uid
    returning display_name, wallet_address into v_name, v_login_wallet;
  end;

  v_login_cmp   := public.chain_norm_addr(v_chain, v_login_wallet);
  v_deposit_cmp := public.chain_norm_addr(v_chain, p_deposit_wallet);

  -- The signed-in wallet must belong to the chain being joined. A Solana
  -- session cannot pay an X Layer seat, and the reverse is also refused.
  if v_chain = 'xlayer' and v_login_cmp !~ '^0x[0-9a-f]{40}$' then
    raise exception 'deposit_wallet_mismatch: deposit must come from your signed-in wallet';
  end if;
  if v_chain = 'solana' and v_login_cmp ~* '^0x' then
    raise exception 'deposit_wallet_mismatch: deposit must come from your signed-in wallet';
  end if;

  if v_login_wallet is null or v_login_cmp <> v_deposit_cmp then
    raise exception 'deposit_wallet_mismatch: deposit must come from your signed-in wallet';
  end if;

  insert into public.profile_wallets (user_id, chain, wallet_address, updated_at)
  values (v_uid, v_chain, v_login_cmp, timezone('utc', now()))
  on conflict (user_id, chain) do update
    set wallet_address = excluded.wallet_address,
        updated_at = excluded.updated_at;

  select mp.match_id, mp.seat, m.status, m.max_players, m.started_at, m.chain
  into   v_existing
  from   public.match_players mp
  join   public.matches m on m.id = mp.match_id
  where  mp.user_id = v_uid
    and  m.status in ('waiting', 'active')
  limit 1;

  if found and v_existing.status = 'active' then
    perform public.finalize_match(
      v_existing.match_id,
      v_existing.started_at is not null
        and now() >= v_existing.started_at
                     + make_interval(secs => public.match_duration_seconds(v_existing.max_players))
    );

    select mp.match_id, mp.seat, m.status, m.max_players, m.started_at, m.chain
    into   v_existing
    from   public.match_players mp
    join   public.matches m on m.id = mp.match_id
    where  mp.user_id = v_uid
      and  m.status in ('waiting', 'active')
    limit 1;
  end if;

  if found then
    -- A seat already held on the other chain cannot be resumed by this join.
    -- Return the existing seat only when it is on the same chain; otherwise
    -- refuse so a player cannot sit in two pots, and cannot be pulled into
    -- the wrong chain's match.
    if v_existing.chain is distinct from v_chain then
      raise exception 'already_in_match: finish or leave your current match before joining on another chain';
    end if;
    return jsonb_build_object(
      'match_id',    v_existing.match_id,
      'seat',        v_existing.seat,
      'status',      v_existing.status,
      'max_players', v_existing.max_players,
      'chain',       v_existing.chain,
      'rejoining',   true
    );
  end if;

  if exists (
    select 1 from public.consumed_deposits
    where chain = v_chain and deposit_tx = v_deposit_tx
  ) then
    raise exception 'deposit_already_used: this deposit was already spent on a match entry';
  end if;

  -- Capacity is per chain so X Layer rooms cannot fill the Solana cap.
  perform pg_advisory_xact_lock(hashtext('fight10_pvp_capacity:' || v_chain));
  if (select count(*) from public.match_players mp
      join public.matches m on m.id = mp.match_id
      where m.status in ('waiting', 'active')
        and m.chain = v_chain) >= public.pvp_capacity_cap() then
    raise exception 'servers_full: % player cap reached, try again shortly', public.pvp_capacity_cap();
  end if;

  -- Only seat into a waiting match of the SAME chain and size.
  select m.id into v_match_id
  from   public.matches m
  where  m.status      = 'waiting'
    and  m.max_players = v_size
    and  m.chain       = v_chain
    and  (select count(*) from public.match_players mp where mp.match_id = m.id) < m.max_players
  order  by m.created_at
  for update of m skip locked
  limit  1;

  if found then
    select min(s) into v_seat
    from   generate_series(1, v_size) s
    where  s not in (select seat from public.match_players where match_id = v_match_id);

    insert into public.match_players (match_id, user_id, seat, display_name, deposit_tx, deposit_wallet, chain)
    values (v_match_id, v_uid, v_seat, v_name, v_deposit_tx, trim(p_deposit_wallet), v_chain);

    insert into public.consumed_deposits (deposit_tx, user_id, match_id, chain)
    values (v_deposit_tx, v_uid, v_match_id, v_chain);

    update public.matches
    set pot_tokens = pot_tokens + coalesce(entry_fee_tokens, c_entry_fee)
    where id = v_match_id;

    select count(*) into v_count from public.match_players where match_id = v_match_id;
    if v_count >= v_size then
      update public.matches
      set status = 'active', started_at = timezone('utc', now())
      where id = v_match_id;
      v_status := 'active';
    else
      v_status := 'waiting';
    end if;

    return jsonb_build_object(
      'match_id',    v_match_id,
      'seat',        v_seat,
      'status',      v_status,
      'max_players', v_size,
      'chain',       v_chain
    );
  end if;

  select count(*) into v_rooms
  from   public.matches
  where  status in ('waiting', 'active')
    and  max_players = v_size
    and  chain = v_chain;

  if v_rooms >= c_rooms_per_mode then
    raise exception 'rooms_full: all % %-%-player rooms are full',
      c_rooms_per_mode, v_size, v_size;
  end if;

  select entry_fee_tokens, winner_share_bps
  into   v_fee, v_share
  from   public.pvp_config
  limit  1;
  select duration_seconds into v_dur
  from   public.match_config
  where  max_players = v_size;

  insert into public.matches (
    status, max_players, created_by,
    entry_fee_tokens, winner_share_bps, duration_seconds,
    token_address, chain_id, escrow_wallet, chain
  )
  values (
    'waiting', v_size, v_uid,
    coalesce(v_fee, 10000), coalesce(v_share, 9000), v_dur,
    nullif(v_token, ''), p_chain_id, nullif(v_escrow, ''), v_chain
  )
  returning id into v_match_id;

  v_seat := 1;
  insert into public.match_players (match_id, user_id, seat, display_name, deposit_tx, deposit_wallet, chain)
  values (v_match_id, v_uid, v_seat, v_name, v_deposit_tx, trim(p_deposit_wallet), v_chain);

  insert into public.consumed_deposits (deposit_tx, user_id, match_id, chain)
  values (v_deposit_tx, v_uid, v_match_id, v_chain);

  update public.matches
  set pot_tokens = pot_tokens + coalesce(entry_fee_tokens, c_entry_fee)
  where id = v_match_id;

  return jsonb_build_object(
    'match_id',    v_match_id,
    'seat',        v_seat,
    'status',      'waiting',
    'max_players', v_size,
    'chain',       v_chain
  );
end;
$$;

revoke all on function public.join_pvp_match(uuid, smallint, text, text, text, text, int, text, text) from public, anon, authenticated;
grant execute on function public.join_pvp_match(uuid, smallint, text, text, text, text, int, text, text) to service_role;

commit;
