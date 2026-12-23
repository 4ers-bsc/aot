-- ============================================================================
-- Authoritative match settlement + 2p/5p modes with 20 rooms each.
--
-- 1. settle_authoritative_match — service_role only. The Cloudflare Durable
--    Object calls this when a match ends. Idempotent: a finished match (or one
--    that already has a payouts row) returns the existing result and never
--    double-applies stats. Does NOT insert a payouts row: f10treasurer writes
--    that ledger AFTER the on-chain transfer. Inserting it here would mark
--    payout_state 'confirmed' and close payout_jobs before anyone was paid.
--    Existing finish_match / finalize_match stay in place as the Realtime
--    fallback when VITE_GAME_SERVER_URL is unset.
--
-- 2. Drop 10-player mode. Only 2 and 5 remain. Each mode may have at most 20
--    open/active rooms. player_cap becomes 140 (20*2 + 20*5).
-- ============================================================================

-- --- Mode / room caps -------------------------------------------------------

delete from public.match_config where max_players = 10;

do $$
declare r record;
begin
  for r in
    select conname, conrelid::regclass as tbl
    from pg_constraint
    where conrelid in ('public.matches'::regclass, 'public.match_config'::regclass)
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%max_players%'
  loop
    execute format('alter table %s drop constraint %I', r.tbl, r.conname);
  end loop;
end $$;

alter table public.match_config
  add constraint match_config_max_players_check check (max_players in (2, 5));

-- Historical finished/disputed 10-player rows stay readable; new rooms cannot
-- be created at size 10 (join_pvp_match + this check).
alter table public.matches
  add constraint matches_max_players_check
  check (max_players in (2, 5) or status in ('finished', 'disputed'));

alter table public.pvp_config
  alter column player_cap set default 140;

update public.pvp_config
set player_cap = 140
where id = true and player_cap = 150;

create or replace function public.pvp_capacity_cap()
returns int
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((select player_cap from public.pvp_config where id), 140);
$$;

create or replace function public.pvp_capacity()
returns jsonb
language sql
security definer
set search_path = public
stable
as $$
  select jsonb_build_object(
    'active', (select count(*) from public.match_players mp
               join public.matches m on m.id = mp.match_id
               where m.status in ('waiting', 'active')),
    'cap',    public.pvp_capacity_cap(),
    'rooms_per_mode', 20,
    'rooms_2', (select count(*) from public.matches
                where status in ('waiting', 'active') and max_players = 2),
    'rooms_5', (select count(*) from public.matches
                where status in ('waiting', 'active') and max_players = 5)
  );
$$;

-- join_pvp_match — 2 or 5 players only; at most 20 open/active rooms per mode.
create or replace function public.join_pvp_match(
  p_user_id        uuid,
  p_max_players    smallint default 2,
  p_deposit_tx     text     default null,
  p_display_name   text     default null,
  p_deposit_wallet text     default null,
  p_token_address  text     default null,
  p_chain_id       int      default null,
  p_escrow_wallet  text     default null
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
  v_token        text := regexp_replace(coalesce(trim(p_token_address), ''), '^.*:', '');
  v_escrow       text := regexp_replace(coalesce(trim(p_escrow_wallet),  ''), '^.*:', '');
  c_entry_fee    constant bigint := 10000;
  c_rooms_per_mode constant int := 20;
begin
  if v_uid is null then
    raise exception 'not_authenticated';
  end if;

  if public.is_banned(v_uid) then
    raise exception 'banned: this account is banned from play';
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

  v_deposit_tx := trim(p_deposit_tx);

  perform pg_advisory_xact_lock(hashtext('fight10_join_user:' || v_uid::text));

  v_requested := nullif(trim(p_display_name), '');
  if v_requested is not null and exists (
       select 1 from public.profiles
       where lower(display_name) = lower(v_requested) and user_id <> v_uid
     ) then
    v_requested := null;
  end if;

  begin
    insert into public.profiles as p (user_id, display_name, wallet_address)
    values (
      v_uid,
      coalesce(v_requested, public.generate_unique_username()),
      (select provider_id from auth.identities
         where user_id = v_uid
         order by coalesce(last_sign_in_at, created_at) desc
         limit 1)
    )
    on conflict (user_id) do update
    set display_name   = coalesce(v_requested, p.display_name),
        wallet_address = coalesce(excluded.wallet_address, p.wallet_address)
    where p.user_id = v_uid
    returning display_name, wallet_address into v_name, v_login_wallet;
  exception when unique_violation then
    insert into public.profiles as p (user_id, display_name, wallet_address)
    values (
      v_uid,
      public.generate_unique_username(),
      (select provider_id from auth.identities
         where user_id = v_uid
         order by coalesce(last_sign_in_at, created_at) desc
         limit 1)
    )
    on conflict (user_id) do update
    set wallet_address = coalesce(excluded.wallet_address, p.wallet_address)
    where p.user_id = v_uid
    returning display_name, wallet_address into v_name, v_login_wallet;
  end;

  if v_login_wallet is null
     or regexp_replace(trim(v_login_wallet),  '^.*:', '')
      <> regexp_replace(trim(p_deposit_wallet), '^.*:', '') then
    raise exception 'deposit_wallet_mismatch: deposit must come from your signed-in wallet';
  end if;

  select mp.match_id, mp.seat, m.status, m.max_players, m.started_at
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

    select mp.match_id, mp.seat, m.status, m.max_players, m.started_at
    into   v_existing
    from   public.match_players mp
    join   public.matches m on m.id = mp.match_id
    where  mp.user_id = v_uid
      and  m.status in ('waiting', 'active')
    limit 1;
  end if;

  if found then
    return jsonb_build_object(
      'match_id',    v_existing.match_id,
      'seat',        v_existing.seat,
      'status',      v_existing.status,
      'max_players', v_existing.max_players,
      'rejoining',   true
    );
  end if;

  if exists (select 1 from public.consumed_deposits where deposit_tx = v_deposit_tx) then
    raise exception 'deposit_already_used: this deposit was already spent on a match entry';
  end if;

  perform pg_advisory_xact_lock(hashtext('fight10_pvp_capacity'));
  if (select count(*) from public.match_players mp
      join public.matches m on m.id = mp.match_id
      where m.status in ('waiting', 'active')) >= public.pvp_capacity_cap() then
    raise exception 'servers_full: % player cap reached, try again shortly', public.pvp_capacity_cap();
  end if;

  select m.id into v_match_id
  from   public.matches m
  where  m.status      = 'waiting'
    and  m.max_players = v_size
    and  (select count(*) from public.match_players mp where mp.match_id = m.id) < m.max_players
  order  by m.created_at
  for update of m skip locked
  limit  1;

  if found then
    select min(s) into v_seat
    from   generate_series(1, v_size) s
    where  s not in (select seat from public.match_players where match_id = v_match_id);

    insert into public.match_players (match_id, user_id, seat, display_name, deposit_tx, deposit_wallet)
    values (v_match_id, v_uid, v_seat, v_name, v_deposit_tx, trim(p_deposit_wallet));

    insert into public.consumed_deposits (deposit_tx, user_id, match_id)
    values (v_deposit_tx, v_uid, v_match_id);

    update public.matches
    set pot_tokens = pot_tokens + c_entry_fee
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
      'max_players', v_size
    );
  end if;

  select count(*) into v_rooms
  from   public.matches
  where  status in ('waiting', 'active')
    and  max_players = v_size;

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
    token_address, chain_id, escrow_wallet
  )
  values (
    'waiting', v_size, v_uid,
    coalesce(v_fee, 10000), coalesce(v_share, 9000), v_dur,
    nullif(v_token, ''), p_chain_id, nullif(v_escrow, '')
  )
  returning id into v_match_id;

  v_seat := 1;
  insert into public.match_players (match_id, user_id, seat, display_name, deposit_tx, deposit_wallet)
  values (v_match_id, v_uid, v_seat, v_name, v_deposit_tx, trim(p_deposit_wallet));

  insert into public.consumed_deposits (deposit_tx, user_id, match_id)
  values (v_deposit_tx, v_uid, v_match_id);

  update public.matches
  set pot_tokens = pot_tokens + c_entry_fee
  where id = v_match_id;

  return jsonb_build_object(
    'match_id',    v_match_id,
    'seat',        v_seat,
    'status',      'waiting',
    'max_players', v_size
  );
end;
$$;

revoke all on function public.join_pvp_match(uuid, smallint, text, text, text, text, int, text) from public, anon, authenticated;
grant execute on function public.join_pvp_match(uuid, smallint, text, text, text, text, int, text) to service_role;

-- --- Authoritative settlement ----------------------------------------------

create or replace function public.settle_authoritative_match(
  p_match_id uuid,
  p_winner_id uuid,
  p_summary jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_role     text;
  v_status   text;
  v_winner   uuid;
  v_players  int;
  v_fee      int;
  v_share    int;
  v_pot      bigint;
  v_prize    bigint;
  v_ended    timestamptz;
begin
  v_role := coalesce(auth.role(), current_setting('request.jwt.claim.role', true), '');
  if v_role <> '' and v_role <> 'service_role' then
    raise exception 'settle_authoritative_match: service_role only';
  end if;

  select status, winner_user_id, ended_at,
         coalesce(entry_fee_tokens, 10000),
         coalesce(winner_share_bps, 9000)
    into v_status, v_winner, v_ended, v_fee, v_share
  from public.matches
  where id = p_match_id
  for update;

  if v_status is null then
    raise exception 'match_not_found';
  end if;

  select count(*) into v_players from public.match_players where match_id = p_match_id;
  v_pot := v_fee::bigint * v_players::bigint;
  -- Same integer math f10treasurer uses: pot * winner_share_bps / 10000.
  -- Token decimals are resolved live by the treasurer from the mint (Pump.fun
  -- $GULAG uses 6); this RPC records whole-token prize math only.
  v_prize := (v_pot * v_share::bigint) / 10000;

  if v_status = 'finished' or exists (select 1 from public.payouts where match_id = p_match_id) then
    return jsonb_build_object(
      'ok', true,
      'idempotent', true,
      'match_id', p_match_id,
      'status', v_status,
      'winner_user_id', v_winner,
      'prize_tokens', v_prize,
      'pot_tokens', v_pot
    );
  end if;

  if v_status <> 'active' then
    raise exception 'match_not_active';
  end if;

  if p_winner_id is null or not exists (
    select 1 from public.match_players
    where match_id = p_match_id and user_id = p_winner_id
  ) then
    raise exception 'winner_not_in_match';
  end if;

  update public.matches
  set status = 'finished',
      winner_user_id = p_winner_id,
      shadow_winner = p_winner_id,
      ended_at = timezone('utc', now()),
      shadow_meta = coalesce(p_summary, '{}'::jsonb) || jsonb_build_object(
        'source', 'authoritative',
        'prize_tokens', v_prize,
        'pot_tokens', v_pot,
        'player_count', v_players
      )
  where id = p_match_id;

  perform public.apply_match_result(p_match_id, p_winner_id);

  return jsonb_build_object(
    'ok', true,
    'idempotent', false,
    'match_id', p_match_id,
    'status', 'finished',
    'winner_user_id', p_winner_id,
    'prize_tokens', v_prize,
    'pot_tokens', v_pot
  );
end;
$$;

revoke all on function public.settle_authoritative_match(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.settle_authoritative_match(uuid, uuid, jsonb) to service_role;
