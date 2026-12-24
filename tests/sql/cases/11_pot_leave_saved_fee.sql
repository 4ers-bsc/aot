-- Leaving a waiting lobby subtracts the fee saved on that match.
begin;
do $$
declare
  u1 uuid := tests.create_player('solana:LeaveA');
  u2 uuid := tests.create_player('solana:LeaveB');
  res jsonb; m uuid;
begin
  res := tests.join(u1, 5, 'sig_leave_a', 'solana:LeaveA');
  m := (res ->> 'match_id')::uuid;
  update public.matches set entry_fee_tokens = 6000, pot_tokens = 6000 where id = m;
  res := tests.join(u2, 5, 'sig_leave_b', 'solana:LeaveB');
  perform tests.is((select pot_tokens from public.matches where id = m), 12000::bigint, 'pot grew by saved fee');
  perform tests.set_uid(u2);
  perform public.leave_my_matches();
  perform tests.is((select pot_tokens from public.matches where id = m), 6000::bigint, 'leave removed the saved fee');
end;
$$;
rollback;
