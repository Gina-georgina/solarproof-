-- Tests for public.expire_stale_pending_jobs (#802).
-- Run against a scratch database:  psql -v ON_ERROR_STOP=1 -f supabase/tests/expire_stale_pending_jobs.sql
begin;

-- The updated_at trigger would overwrite our fixtures, so disable it here.
alter table jobs disable trigger jobs_updated_at;

insert into jobs (id, type, status, updated_at) values
  ('00000000-0000-0000-0000-000000000001', 'anchor_and_mint', 'pending', now() - interval '2 hours'),   -- stale
  ('00000000-0000-0000-0000-000000000002', 'anchor_and_mint', 'pending', now() - interval '30 minutes'), -- fresh
  ('00000000-0000-0000-0000-000000000003', 'anchor_and_mint', 'running', now() - interval '3 hours'),    -- not pending
  ('00000000-0000-0000-0000-000000000004', 'anchor_and_mint', 'done',    now() - interval '3 hours');    -- not pending

do $$
declare n integer;
begin
  n := public.expire_stale_pending_jobs();
  assert n = 1, format('expected exactly 1 expired job, got %s', n);

  assert (select status from jobs where id = '00000000-0000-0000-0000-000000000001') = 'failed', 'stale job must be failed';
  assert (select error  from jobs where id = '00000000-0000-0000-0000-000000000001') = 'worker_timeout', 'stale job error must be worker_timeout';
  assert (select status from jobs where id = '00000000-0000-0000-0000-000000000002') = 'pending', 'fresh pending job must be untouched';
  assert (select status from jobs where id = '00000000-0000-0000-0000-000000000003') = 'running', 'running job must be untouched';
  assert (select status from jobs where id = '00000000-0000-0000-0000-000000000004') = 'done', 'done job must be untouched';

  -- A second run is a no-op.
  assert public.expire_stale_pending_jobs() = 0, 'second run must expire nothing';
end;
$$;

-- More than the threshold expiring in one run: all are expired, and missing
-- vault secrets must only warn, never fail the run.
insert into jobs (type, status, updated_at)
select 'anchor_and_mint', 'pending', now() - interval '2 hours' from generate_series(1, 11);

do $$
declare n integer;
begin
  n := public.expire_stale_pending_jobs();
  assert n = 11, format('expected 11 expired jobs, got %s', n);
  assert (select count(*) from jobs where status = 'failed' and error = 'worker_timeout') = 12, 'all stale jobs must be failed with worker_timeout';
end;
$$;

rollback;
