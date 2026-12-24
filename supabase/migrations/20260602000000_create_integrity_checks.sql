-- Create integrity_checks table for anti-entropy verification of readings vs on-chain anchors
-- Issue #865: Nightly job re-verifies anchored readings match their on-chain hash

create table if not exists public.integrity_checks (
  id uuid primary key default gen_random_uuid(),
  checked_at timestamptz not null default now(),
  total_checked int not null default 0,
  mismatch_count int not null default 0,
  mismatches jsonb not null default '[]'::jsonb,
  status text not null default 'ok'
);

-- Index for querying recent checks (nightly job history, dashboards)
create index if not exists integrity_checks_checked_at_desc_idx
  on public.integrity_checks (checked_at desc);

-- Index for filtering by status (e.g. finding mismatches)
create index if not exists integrity_checks_status_idx
  on public.integrity_checks (status);

-- Restrict access to service_role only (following audit_logs migration style)
alter table public.integrity_checks enable row level security;

revoke all on table public.integrity_checks from anon, authenticated;
grant select, insert on table public.integrity_checks to service_role;

-- Service role bypasses RLS; no policies needed for anon/authenticated since access is revoked.
-- Explicit policy for service_role to be safe if RLS is enforced for it in some environments.
drop policy if exists "service_role can read integrity_checks" on public.integrity_checks;
create policy "service_role can read integrity_checks"
  on public.integrity_checks
  for select
  to service_role
  using (true);

drop policy if exists "service_role can insert integrity_checks" on public.integrity_checks;
create policy "service_role can insert integrity_checks"
  on public.integrity_checks
  for insert
  to service_role
  with check (true);

comment on table public.integrity_checks is 'Results of anti-entropy checks verifying anchored readings match on-chain hashes (issue #865)';
comment on column public.integrity_checks.total_checked is 'Number of anchored readings checked in this run';
comment on column public.integrity_checks.mismatch_count is 'Number of readings whose hash did not match the on-chain anchor';
comment on column public.integrity_checks.mismatches is 'JSON array of mismatch details (reading id, expected/actual hash, etc.)';
comment on column public.integrity_checks.status is 'Overall status of the check run: ok, mismatch, or error';