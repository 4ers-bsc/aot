-- ---------------------------------------------------------------------------
-- Enable the stale-match sweeper (pg_cron). Previously only present as a
-- commented-out line. Runs close_stale_matches() every minute so matches past
-- their hard deadline, and lobbies waiting > 15 min, settle even if every
-- client vanished.
--
-- Requires pg_cron to be enabled (Supabase: Database → Extensions → pg_cron).
-- If it is not enabled this migration only prints a NOTICE and changes nothing.
-- Safe to re-run: an existing job named 'close-stale' is left as is.
-- ---------------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    raise notice 'pg_cron is not enabled — enable it, then re-run this migration to schedule close-stale';
    return;
  end if;
  if exists (select 1 from cron.job where jobname = 'close-stale') then
    raise notice 'close-stale already scheduled';
    return;
  end if;
  perform cron.schedule('close-stale', '* * * * *', 'select public.close_stale_matches()');
  raise notice 'scheduled close-stale';
end
$$;
