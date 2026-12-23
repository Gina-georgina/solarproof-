# Runbook: Stale pending job expiry

## What it does

`public.expire_stale_pending_jobs()` runs every 10 minutes via **pg_cron**
(job name `expire-stale-pending-jobs`, migration
`20260703000000_expire_stale_pending_jobs_cron.sql`). Any job still in
`pending` whose `updated_at` is older than **1 hour** is set to `failed` with
`error = 'worker_timeout'`, so clients polling `GET /api/jobs/:id` get an
answer instead of waiting forever.

When **more than 10** jobs expire in a single run, the function calls
`POST /api/cron/job-expiry-alert` (via `pg_net`), which raises a Sentry
`error` event tagged `component=job-expiry`.

## One-time setup (per environment)

Store the app URL and the shared cron secret in Supabase Vault:

```sql
select vault.create_secret('https://<your-app>', 'app_url');
select vault.create_secret('<CRON_SECRET value>', 'cron_secret');
```

`CRON_SECRET` must also be set on the web app. Without the Vault secrets the
jobs are still expired; a warning is logged instead of sending the alert.

## When the alert fires

1. Check the queue worker (Redis/BullMQ) is running and consuming
   `stellar-transactions`.
2. Inspect the expired jobs:
   `select id, type, created_at from jobs where error = 'worker_timeout' order by updated_at desc;`
3. Once the worker is healthy, re-submit affected readings; the expired jobs
   are terminal and are not retried automatically.

## Manual run / disable

```sql
select public.expire_stale_pending_jobs();                 -- run now
select cron.unschedule('expire-stale-pending-jobs');       -- disable
```

SQL assertions live in `supabase/tests/expire_stale_pending_jobs.sql`.
