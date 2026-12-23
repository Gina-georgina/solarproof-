-- Harden Row-Level Security on the readings table.
-- Ensures operators can only read readings whose meter belongs to their cooperative,
-- while admins retain full read access. Safe to run on existing databases.

-- Ensure RLS is enabled on the readings table.
alter table if exists public.readings enable row level security;

-- Drop any conflicting/duplicate policies on readings before creating the canonical ones.
drop policy if exists "readings_select_cooperative" on public.readings;
drop policy if exists "readings_select_admin" on public.readings;
drop policy if exists "readings_select_own_cooperative" on public.readings;
drop policy if exists "readings_cooperative_select" on public.readings;
drop policy if exists "readings_admin_select" on public.readings;
drop policy if exists "Enable read access for cooperative members" on public.readings;
drop policy if exists "readings_select_policy" on public.readings;

-- Canonical cooperative-scoped SELECT policy:
-- an operator can only SELECT rows where the meter belongs to their cooperative.
create policy "readings_select_cooperative"
  on public.readings
  for select
  to authenticated
  using (
    exists (
      select 1
      from public.meters m
      where m.id = readings.meter_id
        and m.cooperative_id = auth.cooperative_id()
    )
  );

-- Admin bypass policy: admins can read all readings.
create policy "readings_select_admin"
  on public.readings
  for select
  to authenticated
  using (auth.is_admin());