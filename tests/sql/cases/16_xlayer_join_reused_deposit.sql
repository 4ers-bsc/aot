-- X Layer reused deposit: a hash buys one seat, and a different letter-case of
-- the same hash is the same deposit.
begin;

do $$
declare
  u1  uuid := tests.create_player('ethereum:0xabc00000000000000000000000000000000000a1');
  u2  uuid := tests.create_player('ethereum:0xabc00000000000000000000000000000000000a2');
  res jsonb;
  m   uuid;
  h1  text := '0xaaa0000000000000000000000000000000000000000000000000000000000001';
begin
  res := tests.join(u1, 2, h1, '0xabc00000000000000000000000000000000000a1', null, 'xlayer');
  m := (res ->> 'match_id')::uuid;

  perform tests.throws(
    format('select tests.join(%L::uuid, 2, %L, %L, null, %L)',
           u2, upper(h1), '0xabc00000000000000000000000000000000000a2', 'xlayer'),
    'deposit_already_used%', 'mixed-case replay of an X Layer hash is rejected');

  perform tests.set_uid(u1);
  perform public.leave_my_matches();

  perform tests.throws(
    format('select tests.join(%L::uuid, 2, %L, %L, null, %L)',
           u2, h1, '0xabc00000000000000000000000000000000000a2', 'xlayer'),
    'deposit_already_used%', 'released X Layer seat still cannot reuse the hash');

  -- The same hex string is a different ledger key on Solana only if it were a
  -- valid Solana signature; here we just confirm the X Layer row stayed put.
  perform tests.ok(
    exists (select 1 from public.consumed_deposits where chain = 'xlayer' and deposit_tx = h1),
    'consumed X Layer hash remains after the seat is released');
  perform tests.ok(m is not null, 'original X Layer match id recorded');
end;
$$;

rollback;
