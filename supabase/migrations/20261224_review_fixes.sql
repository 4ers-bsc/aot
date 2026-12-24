-- ---------------------------------------------------------------------------
-- Review fixes (2026-12-24). Safe to run and re-run on an existing database.
-- Apply BEFORE deploying the updated f10join / f10admin edge functions:
--   * f10admin now checks ADMIN_WALLETS via login_wallets_of() (fails closed
--     for wallet admins until this migration exists; ADMIN_USER_IDS unaffected)
--   * f10join now fails closed if enforce_rate_limit errors.
-- ---------------------------------------------------------------------------

begin;

-- ── 1. Profile writes (#260) ────────────────────────────────────────────────
-- Supabase grants anon/authenticated ALL on public tables by default, and a
-- column-level GRANT only adds rights. Revoke the table-wide privileges, then
-- grant back exactly what the client uses: SELECT and UPDATE(display_name,
-- skin_id). All other profile writes go through SECURITY DEFINER functions.
revoke all on public.profiles from anon, authenticated;
grant select, update (display_name, skin_id) on public.profiles to authenticated;

-- Wallets a user has actually signed in with (auth.identities). Service role only.
create or replace function public.login_wallets_of(p_user_id uuid)
returns text[]
language sql
stable
security definer
set search_path = public, auth
as $$
  select coalesce(array_agg(distinct regexp_replace(trim(provider_id), '^.*:', '')), '{}')
  from auth.identities
  where user_id = p_user_id
    and provider_id is not null;
$$;
revoke all on function public.login_wallets_of(uuid) from public, anon, authenticated;
grant execute on function public.login_wallets_of(uuid) to service_role;

-- One-time repair of wallets rewritten through the old hole: reset any stored
-- wallet_address that does not match the owner's latest sign-in wallet.
do $$
declare
  v_fixed bigint;
begin
  update public.profiles p
  set wallet_address = i.provider_id
  from (
    select distinct on (user_id) user_id, provider_id
    from auth.identities
    where provider_id is not null
    order by user_id, coalesce(last_sign_in_at, created_at) desc
  ) i
  where i.user_id = p.user_id
    and nullif(trim(p.wallet_address), '') is not null
    and regexp_replace(trim(p.wallet_address), '^.*:', '')
        <> regexp_replace(trim(i.provider_id), '^.*:', '');
  get diagnostics v_fixed = row_count;
  raise notice 'profile_write_guard: reset % profile wallet(s) that did not match the owner''s sign-in wallet', v_fixed;
end
$$;

-- Belt and braces: even if table-wide UPDATE were re-granted later, a
-- signed-in (non service-role) client may only change display_name / skin_id.
-- Trigger functions run as the invoking role, so current_user catches direct
-- SQL and PostgREST alike. SECURITY DEFINER functions run as their owner, so
-- legitimate server-side profile writes are unaffected.
create or replace function public.profiles_guard_client_update()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_user in ('authenticated', 'anon') then
    if (to_jsonb(new) - 'display_name' - 'skin_id') is distinct from (to_jsonb(old) - 'display_name' - 'skin_id') then
      raise exception 'profile_read_only: only display_name and skin_id may be changed';
    end if;
  end if;
  return new;
end;
$$;
drop trigger if exists trg_profiles_guard_client_update on public.profiles;
create trigger trg_profiles_guard_client_update
  before update on public.profiles
  for each row execute function public.profiles_guard_client_update();

-- ── 2. Rate limiter privileges ──────────────────────────────────────────────
-- Signed-in users could call enforce_rate_limit directly with their own
-- p_action / p_max / p_window (e.g. a zero window resets their counter).
-- Internal callers are SECURITY DEFINER functions owned by the same owner.
revoke execute on function public.enforce_rate_limit(text, int, interval) from public, anon, authenticated;
grant execute on function public.enforce_rate_limit(text, int, interval) to service_role;


-- Service-role variant keyed by explicit user id, so f10join can throttle
-- without letting players call the limiter themselves.
create or replace function public.enforce_rate_limit_for(
  p_user_id uuid,
  p_action  text,
  p_max     int,
  p_window  interval
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count int;
begin
  if p_user_id is null then
    raise exception 'not_authenticated';
  end if;

  insert into public.rate_limits as rl (user_id, action, window_start, count)
  values (p_user_id, p_action, now(), 1)
  on conflict (user_id, action) do update
    set count = case when rl.window_start < now() - p_window then 1
                     else rl.count + 1 end,
        window_start = case when rl.window_start < now() - p_window then now()
                            else rl.window_start end
  returning count into v_count;

  if v_count > p_max then
    raise exception 'rate_limited: too many % requests', p_action;
  end if;
end;
$$;
revoke all on function public.enforce_rate_limit_for(uuid, text, int, interval) from public, anon, authenticated;
grant execute on function public.enforce_rate_limit_for(uuid, text, int, interval) to service_role;

-- ── 3. Protect money tables from admin wipes ────────────────────────────────
-- consumed_deposits is the permanent single-use ledger for deposit signatures;
-- wiping it (or matches / match_players / payouts / payout_jobs) would allow
-- old deposits to be replayed or erase payout history.
create or replace function public.admin_is_protected_table(p_table text)
returns boolean language sql immutable set search_path = public as $$
  select p_table in (
    'pvp_config', 'match_config', 'maintain', 'escrow_payout_lock',
    'consumed_deposits', 'payouts', 'payout_jobs', 'matches', 'match_players'
  );
$$;
revoke all on function public.admin_is_protected_table(text) from public, anon, authenticated;
grant execute on function public.admin_is_protected_table(text) to service_role;

-- ── 4. pot_tokens uses the fee saved on the match ───────────────────────────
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
    -- Fee snapshotted on this match, not the fixed 10000 constant.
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
  -- Fee snapshotted on this match, not the fixed 10000 constant.
  set pot_tokens = pot_tokens + coalesce(entry_fee_tokens, c_entry_fee)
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

create or replace function public.leave_my_matches()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid         uuid := auth.uid();
  r             record;
  v_remaining   integer;
  v_had_deposit boolean;
  c_entry_fee   constant bigint := 10000;
begin
  if v_uid is null then
    raise exception 'not_authenticated';
  end if;

  for r in
    select m.id, m.status, m.entry_fee_tokens
    from public.matches m
    join public.match_players mp on mp.match_id = m.id
    where mp.user_id = v_uid and m.status in ('waiting', 'active')
  loop
    if r.status = 'waiting' then
      select (deposit_tx is not null) into v_had_deposit
      from public.match_players
      where match_id = r.id and user_id = v_uid;

      delete from public.match_players where match_id = r.id and user_id = v_uid;

      if v_had_deposit then
        update public.matches
        set pot_tokens = greatest(0, pot_tokens - coalesce(r.entry_fee_tokens, c_entry_fee))
        where id = r.id;
      end if;

      select count(*) into v_remaining from public.match_players where match_id = r.id;
      if v_remaining = 0 then
        update public.matches set status = 'finished', ended_at = timezone('utc', now()) where id = r.id;
      end if;
    end if;
  end loop;
end;
$$;

commit;
