-- Rollback: auto-expire stale pending jobs (#802)
do $$
begin
  perform cron.unschedule(jobid) from cron.job where jobname = 'expire-stale-pending-jobs';
end;
$$;

drop function if exists public.expire_stale_pending_jobs(interval, integer);
