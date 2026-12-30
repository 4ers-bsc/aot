-- X Layer wrong wallet: deposit signer must equal the signed-in wallet,
-- compared case-insensitively. A Solana login cannot take an X Layer seat.
begin;

do $$
declare
  u1  uuid := tests.create_player('ethereum:0xabc00000000000000000000000000000000000b1');
  u2  uuid := tests.create_player('solana:WalletStaySol');
  res jsonb;
begin
  perform tests.throws(
    format('select tests.join(%L::uuid, 2, %L, %L, null, %L)',
           u1,
           '0xbbb0000000000000000000000000000000000000000000000000000000000001',
           '0xabc00000000000000000000000000000000000b2',
           'xlayer'),
    'deposit_wallet_mismatch%', 'X Layer deposit from a different wallet is rejected');

  perform tests.ok(
    not exists (select 1 from public.match_players where user_id = u1),
    'rejected X Layer join takes no seat');
  perform tests.ok(
    not exists (select 1 from public.consumed_deposits
                where deposit_tx = '0xbbb0000000000000000000000000000000000000000000000000000000000001'),
    'rejected X Layer join does not consume the deposit');

  -- Checksum vs lowercase of the SAME address must match.
  res := tests.join(
    u1, 2,
    '0xbbb0000000000000000000000000000000000000000000000000000000000002',
    '0xABC00000000000000000000000000000000000B1',
    null, 'xlayer');
  perform tests.is(res ->> 'status', 'waiting', 'checksummed deposit wallet matches lowercase login');

  -- A Solana session cannot join the X Layer chain.
  perform tests.throws(
    format('select tests.join(%L::uuid, 2, %L, %L, null, %L)',
           u2, 'sig_sol_on_xlayer', 'solana:WalletStaySol', 'xlayer'),
    'deposit_wallet_mismatch%', 'Solana login cannot join an X Layer match');
end;
$$;

rollback;
