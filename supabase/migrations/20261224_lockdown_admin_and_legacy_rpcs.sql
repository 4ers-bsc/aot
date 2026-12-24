-- ---------------------------------------------------------------------------
-- Lock down admin data-ops RPCs and the legacy client settlement RPCs.
-- Safe to run and re-run on an existing database.
--
-- admin_* helpers were revoked from PUBLIC and granted to service_role, but
-- Supabase also grants EXECUTE to anon / authenticated by default. Those
-- role grants survive a PUBLIC revoke, so a signed-in player could still
-- call admin_truncate_all() / admin_export_table() via PostgREST.
--
-- finish_match / try_finalize are the old client-driven settlement path.
-- Authoritative matches settle through settle_authoritative_match
-- (service_role). Leaving the legacy RPCs executable by players lets a
-- client nudge or spoof settlement outside the match server.
--
-- Every overload of each name is covered (signatures have changed over
-- time: finish_match(uuid, int), finish_match(uuid, uuid), etc.).
-- ---------------------------------------------------------------------------

begin;

do $$
declare
  r record;
begin
  for r in
    select p.oid::regprocedure as sig
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in (
        'admin_truncate_all',
        'admin_truncate_table',
        'admin_export_table',
        'admin_snapshot',
        'admin_db_stats',
        'admin_assert_public_table',
        'finish_match',
        'try_finalize'
      )
  loop
    execute format('revoke all on function %s from public, anon, authenticated', r.sig);
    execute format('grant execute on function %s to service_role', r.sig);
  end loop;
end
$$;

commit;
