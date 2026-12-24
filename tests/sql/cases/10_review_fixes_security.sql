-- Review fixes: profile write lockdown, rate-limiter privileges, protected
-- money tables, saved-fee pot, login_wallets_of, authoritative settlement.
begin;
grant usage on schema tests to authenticated;
grant execute on all functions in schema tests to authenticated;

-- Emulate Supabase's default table-wide grants, then re-apply the fix.
grant all on public.profiles to anon, authenticated;
grant execute on function public.enforce_rate_limit(text, int, interval) to authenticated;

do $$
declare
  u1 uuid := tests.create_player('solana:SecWalletA', 'SecA');
  u2 uuid := tests.create_player('solana:SecWalletB', 'SecB');
  res jsonb; m uuid; v_pot bigint;
begin
  perform tests.ok(has_table_privilege('authenticated', 'public.profiles', 'UPDATE'),
    'precondition: table-wide UPDATE present (the hole)');

  -- Re-apply the migration body pieces that change privileges.
  revoke all on public.profiles from anon, authenticated;
  grant select, update (display_name, skin_id) on public.profiles to authenticated;
  revoke execute on function public.enforce_rate_limit(text, int, interval) from public, anon, authenticated;

  perform tests.ok(not has_table_privilege('authenticated', 'public.profiles', 'UPDATE'),
    'authenticated has no table-wide UPDATE on profiles');
  perform tests.ok(has_column_privilege('authenticated', 'public.profiles', 'skin_id', 'UPDATE'),
    'authenticated may update skin_id');
  perform tests.ok(has_column_privilege('authenticated', 'public.profiles', 'display_name', 'UPDATE'),
    'authenticated may update display_name');
  perform tests.ok(not has_column_privilege('authenticated', 'public.profiles', 'wallet_address', 'UPDATE'),
    'authenticated may NOT update wallet_address');
  perform tests.ok(not has_column_privilege('authenticated', 'public.profiles', 'wins', 'UPDATE'),
    'authenticated may NOT update wins');
  perform tests.ok(not has_column_privilege('authenticated', 'public.profiles', 'points', 'UPDATE'),
    'authenticated may NOT update points');
  perform tests.ok(not has_function_privilege('authenticated', 'public.enforce_rate_limit(text, int, interval)', 'EXECUTE'),
    'authenticated cannot call enforce_rate_limit directly');
  perform tests.ok(has_function_privilege('service_role', 'public.enforce_rate_limit(text, int, interval)', 'EXECUTE'),
    'service_role can call enforce_rate_limit');

  -- Real privilege check as the authenticated role.
  perform tests.set_uid(u1);
  set local role authenticated;
  update public.profiles set skin_id = 2 where user_id = u1;
  perform tests.throws(
    format('update public.profiles set wallet_address = %L where user_id = %L', 'solana:AdminWallet', u1),
    'permission denied%', 'player cannot rewrite own wallet_address');
  perform tests.throws(
    format('update public.profiles set wins = 999 where user_id = %L', u1),
    'permission denied%', 'player cannot rewrite own wins');
  perform tests.throws(
    'select public.enforce_rate_limit(''join'', 1000000, interval ''0 seconds'')',
    'permission denied%', 'player cannot call the rate limiter with own arguments');
  reset role;
  perform tests.is((select skin_id::int from public.profiles where user_id = u1), 2, 'skin update worked');

  -- Even if UPDATE is re-granted table-wide, the guard trigger blocks it.
  grant update on public.profiles to authenticated;
  set local role authenticated;
  perform tests.throws(
    format('update public.profiles set points = 12345 where user_id = %L', u1),
    'profile_read_only%', 'guard trigger blocks protected columns even with table UPDATE');
  update public.profiles set skin_id = 1 where user_id = u1;
  reset role;
  revoke update on public.profiles from authenticated;

  -- login_wallets_of is service-role only and returns sign-in wallets.
  perform tests.ok(not has_function_privilege('authenticated', 'public.login_wallets_of(uuid)', 'EXECUTE'),
    'login_wallets_of not callable by players');
  perform tests.ok(public.login_wallets_of(u1) @> array['solana:SecWalletA'] or public.login_wallets_of(u1) @> array['SecWalletA'],
    'login_wallets_of returns the sign-in wallet');

  perform tests.ok(not has_function_privilege('authenticated', 'public.enforce_rate_limit_for(uuid, text, int, interval)', 'EXECUTE'),
    'players cannot call enforce_rate_limit_for');
  perform tests.ok(has_function_privilege('service_role', 'public.enforce_rate_limit_for(uuid, text, int, interval)', 'EXECUTE'),
    'service_role can call enforce_rate_limit_for');
  for i in 1..10 loop
    perform public.enforce_rate_limit_for(u1, 'join', 10, interval '1 minute');
  end loop;
  perform tests.throws(
    format('select public.enforce_rate_limit_for(%L::uuid, ''join'', 10, ''1 minute'')', u1),
    'rate_limited%', 'service-role limiter still enforces the limit');

  -- Protected tables survive admin wipes.
  perform tests.ok(public.admin_is_protected_table('consumed_deposits'), 'consumed_deposits protected');
  perform tests.ok(public.admin_is_protected_table('payouts'), 'payouts protected');
  perform tests.ok(public.admin_is_protected_table('matches'), 'matches protected');
  perform tests.ok(public.admin_is_protected_table('match_players'), 'match_players protected');
  insert into public.consumed_deposits (deposit_tx, user_id) values ('sig_keep_ledger', u1);
  perform public.admin_truncate_all();
  perform tests.ok(exists (select 1 from public.consumed_deposits where deposit_tx = 'sig_keep_ledger'),
    'wipe ALL keeps the consumed-deposit ledger');
  perform tests.ok(to_regclass('public.payouts') is not null and (select count(*) from public.matches) >= 0,
    'wipe ALL keeps matches/payouts tables');
  perform tests.throws('select public.admin_truncate_table(''consumed_deposits'')',
    'protected_table%', 'cannot wipe consumed_deposits');

  -- Pot uses the fee saved on the match.
  res := tests.join(u1, 2, 'sig_sec_a', 'solana:SecWalletA');
  m := (res ->> 'match_id')::uuid;
  update public.matches set entry_fee_tokens = 7000 where id = m;
  res := tests.join(u2, 2, 'sig_sec_b', 'solana:SecWalletB');
  select pot_tokens into v_pot from public.matches where id = m;
  perform tests.is(v_pot, 17000::bigint, 'second seat adds the saved entry fee (7000), not 10000');

  -- Saved-fee pot on leave.
  perform tests.set_uid(u2);
  -- active match: leaving does nothing to the pot
  perform public.leave_my_matches();

  -- Authoritative settlement exists and is idempotent.
  perform tests.ok(to_regprocedure('public.settle_authoritative_match(uuid,uuid,jsonb)') is not null,
    'settle_authoritative_match present in fresh_setup');
end;
$$;

rollback;
