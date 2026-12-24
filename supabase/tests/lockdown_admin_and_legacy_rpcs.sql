-- Privilege test: anon and authenticated cannot execute admin data-ops or
-- legacy settlement RPCs; service_role can. Run after fresh_setup.sql (or
-- after 20261224_lockdown_admin_and_legacy_rpcs.sql on an existing DB).
--
--   psql "$DB_URL" -v ON_ERROR_STOP=1 -f supabase/tests/lockdown_admin_and_legacy_rpcs.sql

begin;

do $$
declare
  fn text;
  locked text[] := array[
    'public.admin_truncate_all()',
    'public.admin_truncate_table(text)',
    'public.admin_export_table(text)',
    'public.admin_snapshot()',
    'public.admin_db_stats()',
    'public.admin_assert_public_table(text)',
    'public.finish_match(uuid, integer)',
    'public.try_finalize(uuid)'
  ];
  extra record;
begin
  foreach fn in array locked loop
    if to_regprocedure(fn) is null then
      raise exception 'ASSERT FAILED: % is missing', fn;
    end if;
    if has_function_privilege('anon', fn, 'EXECUTE') then
      raise exception 'ASSERT FAILED: anon can execute %', fn;
    end if;
    if has_function_privilege('authenticated', fn, 'EXECUTE') then
      raise exception 'ASSERT FAILED: authenticated can execute %', fn;
    end if;
    if not has_function_privilege('service_role', fn, 'EXECUTE') then
      raise exception 'ASSERT FAILED: service_role cannot execute %', fn;
    end if;
  end loop;

  -- Cover any leftover overloads (e.g. finish_match(uuid, uuid)).
  for extra in
    select p.oid::regprocedure as sig
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in (
        'admin_truncate_all', 'admin_truncate_table', 'admin_export_table',
        'admin_snapshot', 'admin_db_stats', 'admin_assert_public_table',
        'finish_match', 'try_finalize'
      )
  loop
    if has_function_privilege('anon', extra.sig, 'EXECUTE') then
      raise exception 'ASSERT FAILED: anon can execute %', extra.sig;
    end if;
    if has_function_privilege('authenticated', extra.sig, 'EXECUTE') then
      raise exception 'ASSERT FAILED: authenticated can execute %', extra.sig;
    end if;
    if not has_function_privilege('service_role', extra.sig, 'EXECUTE') then
      raise exception 'ASSERT FAILED: service_role cannot execute %', extra.sig;
    end if;
  end loop;
end
$$;

rollback;
