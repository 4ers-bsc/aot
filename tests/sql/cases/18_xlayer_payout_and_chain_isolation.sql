-- X Layer payout slot + chain isolation: a Solana waiter and an X Layer waiter
-- of the same size never share a match, and the X Layer winner can claim once.
begin;

do $$
declare
  s1 uuid := tests.create_player('solana:IsoSol1');
  x1 uuid := tests.create_player('ethereum:0xabc00000000000000000000000000000000000c1');
  x2 uuid := tests.create_player('ethereum:0xabc00000000000000000000000000000000000c2');
  sol jsonb;
  xa  jsonb;
  xb  jsonb;
  r_match uuid;
begin
  sol := tests.join(s1, 2, 'sig_iso_sol', 'solana:IsoSol1');
  xa  := tests.join(x1, 2,
    '0xccc0000000000000000000000000000000000000000000000000000000000001',
    '0xabc00000000000000000000000000000000000c1', null, 'xlayer');

  perform tests.ok(sol ->> 'match_id' <> xa ->> 'match_id',
    'Solana and X Layer joiners of the same size get different matches');
  perform tests.is((select chain from public.matches where id = (sol ->> 'match_id')::uuid),
    'solana', 'Solana join stays on Solana');
  perform tests.is((select chain from public.matches where id = (xa ->> 'match_id')::uuid),
    'xlayer', 'X Layer join stays on X Layer');

  xb := tests.join(x2, 2,
    '0xccc0000000000000000000000000000000000000000000000000000000000002',
    '0xabc00000000000000000000000000000000000c2', null, 'xlayer');
  perform tests.is(xb ->> 'match_id', xa ->> 'match_id', 'second X Layer player fills the X Layer match');
  perform tests.is(xb ->> 'status', 'active', 'X Layer match activates');

  r_match := (xb ->> 'match_id')::uuid;
  perform tests.deal_damage(r_match, x1, x2, 100, 40);
  perform tests.set_uid(x2);
  perform public.finish_match(r_match, 0);
  perform tests.set_uid(x1);
  perform public.finish_match(r_match, 100);
  perform tests.is((select status from public.matches where id = r_match),
    'finished', 'X Layer fixture finished with x1 as winner');

  perform tests.set_uid(x2);
  perform tests.is(public.claim_payout_slot(r_match), false,
    'X Layer non-winner cannot claim the payout');

  perform tests.set_uid(x1);
  perform tests.is(public.claim_payout_slot(r_match), true,
    'X Layer winner reserves the payout slot');
  perform tests.is(public.claim_payout_slot(r_match), false,
    'X Layer winner cannot double-reserve a fresh slot');

  update public.matches
  set payout_tx = '0xddd0000000000000000000000000000000000000000000000000000000000001',
      payout_claimed_at = now()
  where id = r_match;
  insert into public.payouts (match_id, winner_user_id, payout_tx, amount_raw, decimals, num_players, chain)
  values (r_match, x1, '0xddd0000000000000000000000000000000000000000000000000000000000001',
          18000, 18, 2, 'xlayer');

  perform tests.is(public.claim_payout_slot(r_match), false,
    'paid X Layer match can never be claimed again');
  perform tests.is((select chain from public.payouts where match_id = r_match),
    'xlayer', 'payout ledger records the X Layer chain');
end;
$$;

rollback;
