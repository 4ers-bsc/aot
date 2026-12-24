-- degentx (skin 3) is a valid saved character; unknown ids stay rejected.
begin;
grant usage on schema tests to authenticated;
grant execute on all functions in schema tests to authenticated;

do $$
declare
  u1 uuid := tests.create_player('solana:DegentxWallet', 'Degentx');
  rec public.profiles%rowtype;
begin
  perform tests.ok(
    (select skins @> array[1, 2, 3]::smallint[] from public.profiles where user_id = u1),
    'new profiles are granted skins 1, 2 and 3'
  );

  perform tests.set_uid(u1);
  set local role authenticated;
  update public.profiles set skin_id = 3 where user_id = u1;
  perform tests.throws(
    format('update public.profiles set skin_id = 5 where user_id = %L', u1),
    '%', 'skin 5 is rejected by the check constraint');
  reset role;
  perform tests.is((select skin_id::int from public.profiles where user_id = u1), 3, 'skin 3 save worked');

  rec := public.complete_onboarding('DegentxAce', 3::smallint);
  perform tests.is(rec.skin_id::int, 3, 'onboarding accepts degentx');
  perform tests.is(rec.display_name, 'DegentxAce', 'onboarding saved the call sign');
end;
$$;

rollback;
