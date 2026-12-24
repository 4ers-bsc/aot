-- anon / authenticated cannot execute admin data-ops or legacy settlement
-- RPCs; service_role can. Mirrors supabase/tests/lockdown_admin_and_legacy_rpcs.sql
-- so the existing SQL runner covers the lockdown.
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
    perform tests.ok(to_regprocedure(fn) is not null, fn || ' exists');
    perform tests.ok(not has_function_privilege('anon', fn, 'EXECUTE'),
      'anon cannot execute ' || fn);
    perform tests.ok(not has_function_privilege('authenticated', fn, 'EXECUTE'),
      'authenticated cannot execute ' || fn);
    perform tests.ok(has_function_privilege('service_role', fn, 'EXECUTE'),
      'service_role can execute ' || fn);
  end loop;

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
    perform tests.ok(not has_function_privilege('anon', extra.sig, 'EXECUTE'),
      'anon cannot execute ' || extra.sig::text);
    perform tests.ok(not has_function_privilege('authenticated', extra.sig, 'EXECUTE'),
      'authenticated cannot execute ' || extra.sig::text);
    perform tests.ok(has_function_privilege('service_role', extra.sig, 'EXECUTE'),
      'service_role can execute ' || extra.sig::text);
  end loop;
end;
$$;

rollback;
