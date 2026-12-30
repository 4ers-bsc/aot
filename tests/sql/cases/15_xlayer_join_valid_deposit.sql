-- X Layer join with a valid deposit: seat, consumed hash, pot, and activation.
-- Mixed-case 0x addresses and hashes compare case-insensitively.
begin;

do $$
declare
  u1      uuid := tests.create_player('ethereum:0xAbC0000000000000000000000000000000000001', 'XJoinA');
  u2      uuid := tests.create_player('ethereum:0xabc0000000000000000000000000000000000002', 'XJoinB');
  res     jsonb;
  m       uuid;
  v_match public.matches%rowtype;
  v_seat  public.match_players%rowtype;
begin
  res := tests.join(
    u1, 2,
    '0xDEAD000000000000000000000000000000000000000000000000000000000001',
    '0xabc0000000000000000000000000000000000001',
    'XJoinA',
    'xlayer'
  );
  m := (res ->> 'match_id')::uuid;

  perform tests.is(res ->> 'status', 'waiting', 'first X Layer joiner waits');
  perform tests.is(res ->> 'chain', 'xlayer', 'join result reports the X Layer chain');
  perform tests.is((res ->> 'seat')::int, 1, 'first X Layer joiner takes seat 1');

  select * into v_seat from public.match_players where match_id = m and user_id = u1;
  perform tests.is(v_seat.deposit_tx,
    '0xdead000000000000000000000000000000000000000000000000000000000001',
    'X Layer deposit hash is stored lowercased');
  perform tests.is(v_seat.chain, 'xlayer', 'seat records the X Layer chain');

  perform tests.ok(
    exists (select 1 from public.consumed_deposits
            where chain = 'xlayer'
              and deposit_tx = '0xdead000000000000000000000000000000000000000000000000000000000001'
              and user_id = u1 and match_id = m),
    'X Layer deposit permanently recorded');

  select * into v_match from public.matches where id = m;
  perform tests.is(v_match.chain, 'xlayer', 'match is on X Layer');
  perform tests.is(v_match.pot_tokens, tests.entry_fee(), 'pot holds one entry fee');

  perform tests.is(
    (select wallet_address from public.profile_wallets where user_id = u1 and chain = 'xlayer'),
    '0xabc0000000000000000000000000000000000001',
    'profile wallet link stored lowercased for X Layer');

  -- Second player, checksummed login vs lowercase deposit, fills the seat.
  res := tests.join(
    u2, 2,
    '0xdead000000000000000000000000000000000000000000000000000000000002',
    '0xAbC0000000000000000000000000000000000002',
    'XJoinB',
    'xlayer'
  );
  perform tests.is(res ->> 'match_id', m::text, 'second X Layer joiner lands in the same match');
  perform tests.is(res ->> 'status', 'active', 'X Layer match activates when full');

  select * into v_match from public.matches where id = m;
  perform tests.is(v_match.pot_tokens, 2 * tests.entry_fee(), 'X Layer pot holds both entry fees');
end;
$$;

rollback;
