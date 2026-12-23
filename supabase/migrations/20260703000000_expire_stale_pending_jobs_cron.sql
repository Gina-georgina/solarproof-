-- Migration: auto-expire stale pending jobs (#802)
--
-- A job stays in `pending` when the worker that should pick it up is down or
-- the queue lost it. Left alone it would be polled by clients forever, so a
-- pg_cron job runs every 10 minutes and fails any job that has been `pending`
-- with no update for more than 1 hour, recording `worker_timeout` as the error.
--
-- When more than 10 jobs expire in a single run, the function also notifies the
-- app's `/api/cron/job-expiry-alert` endpoint (via pg_net), which raises a
-- Sentry alert. The notification is best-effort: a failure there never rolls
-- back the expiry itself.
--
-- Vault secrets (create once per project, see docs/runbooks/stale-job-expiry.md):
--   app_url      - base URL of the web app, e.g. https://solarproof.app
--   cron_secret  - same value as the CRON_SECRET env var of the web app

create extension if not exists pg_cron;
create extension if not exists pg_net;

create or replace function public.expire_stale_pending_jobs(
  p_max_age         interval default interval '1 hour',
  p_alert_threshold integer  default 10
)
returns integer
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_expired     integer;
  v_app_url     text;
  v_cron_secret text;
begin
  with expired as (
    update public.jobs
       set status = 'failed',
           error  = 'worker_timeout'
     where status = 'pending'
       and updated_at < now() - p_max_age
    returning id
  )
  select count(*) into v_expired from expired;

  if v_expired > p_alert_threshold then
    begin
      select decrypted_secret into v_app_url
        from vault.decrypted_secrets where name = 'app_url' limit 1;
      select decrypted_secret into v_cron_secret
        from vault.decrypted_secrets where name = 'cron_secret' limit 1;

      if v_app_url is null or v_cron_secret is null then
        raise warning 'expire_stale_pending_jobs: % jobs expired but vault secrets app_url/cron_secret are not configured; no Sentry alert sent', v_expired;
      else
        perform net.http_post(
          url     := rtrim(v_app_url, '/') || '/api/cron/job-expiry-alert',
          headers := jsonb_build_object(
                       'Content-Type', 'application/json',
                       'x-cron-secret', v_cron_secret
                     ),
          body    := jsonb_build_object(
                       'expired_count', v_expired,
                       'threshold',     p_alert_threshold,
                       'max_age',       p_max_age::text
                     )
        );
      end if;
    exception when others then
      -- Alerting is best-effort: the jobs are already marked failed.
      raise warning 'expire_stale_pending_jobs: alert failed: %', sqlerrm;
    end;
  end if;

  return v_expired;
end;
$$;

comment on function public.expire_stale_pending_jobs(interval, integer) is
  'Fails jobs stuck in pending for longer than p_max_age with error worker_timeout; alerts Sentry (via the app) when more than p_alert_threshold expire in one run. Returns the number of expired jobs.';

revoke all on function public.expire_stale_pending_jobs(interval, integer) from public;

-- Idempotent (re)schedule: every 10 minutes.
do $$
begin
  perform cron.unschedule(jobid) from cron.job where jobname = 'expire-stale-pending-jobs';
  perform cron.schedule(
    'expire-stale-pending-jobs',
    '*/10 * * * *',
    $cron$select public.expire_stale_pending_jobs();$cron$
  );
end;
$$;
