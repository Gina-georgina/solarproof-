-- Migration 003: Row Level Security for multi-tenant isolation
-- Users carry their cooperative_id in JWT app_metadata.
-- The service role key (used by the API) bypasses RLS automatically.

-- Helper: extract cooperative_id from the current user's JWT app_metadata
create or replace function auth.cooperative_id() returns uuid
  language sql stable
  as $$
    select nullif(
      auth.jwt() -> 'app_metadata' ->> 'cooperative_id',
      ''
    )::uuid
  $$;

-- Helper: extract the authenticated user's id from the JWT
create or replace function auth.user_id() returns uuid
  language sql stable
  as $$
    select nullif(
      auth.jwt() ->> 'sub',
      ''
    )::uuid
  $$;

-- ── cooperative_members ─────────────────────────────────────────────────────
-- Membership table: a user may belong to more than one cooperative.
create table if not exists cooperative_members (
  cooperative_id uuid not null references cooperatives(id) on delete cascade,
  user_id uuid not null,
  role text not null default 'member' check (role in ('member', 'admin')),
  created_at timestamptz not null default now(),
  primary key (cooperative_id, user_id)
);

create index if not exists cooperative_members_user_id_idx
  on cooperative_members (user_id);

-- Helper: does the current user belong to the given cooperative?
-- SECURITY DEFINER so the lookup itself is not subject to RLS recursion.
create or replace function auth.is_cooperative_member(target_cooperative_id uuid)
  returns boolean
  language sql stable security definer
  set search_path = public
  as $$
    select exists (
      select 1
      from cooperative_members cm
      where cm.cooperative_id = target_cooperative_id
        and cm.user_id = auth.user_id()
    )
  $$;

-- Helper: is the current user an admin of the given cooperative?
create or replace function auth.is_cooperative_admin(target_cooperative_id uuid)
  returns boolean
  language sql stable security definer
  set search_path = public
  as $$
    select exists (
      select 1
      from cooperative_members cm
      where cm.cooperative_id = target_cooperative_id
        and cm.user_id = auth.user_id()
        and cm.role = 'admin'
    )
  $$;

-- Helper: is the current user a platform admin (explicit bypass)?
create or replace function auth.is_platform_admin() returns boolean
  language sql stable
  as $$
    select coalesce(auth.jwt() ->> 'role', '') = 'admin'
  $$;

-- ── cooperative_members RLS ─────────────────────────────────────────────────
alter table cooperative_members enable row level security;

-- Members can see the membership roster of cooperatives they belong to
create policy "members_select_own_cooperative_members" on cooperative_members
  for select using (auth.is_cooperative_member(cooperative_id));

-- Cooperative admins can manage memberships of their own cooperative
create policy "coop_admins_manage_own_members" on cooperative_members
  for all using (auth.is_cooperative_admin(cooperative_id))
  with check (auth.is_cooperative_admin(cooperative_id));

-- Platform admins can do anything
create policy "platform_admin_all_cooperative_members" on cooperative_members
  for all using (auth.is_platform_admin());

-- ── ensure cooperative_id exists on all tenant tables ───────────────────────
alter table meters add column if not exists cooperative_id uuid references cooperatives(id);
alter table readings add column if not exists cooperative_id uuid references cooperatives(id);
alter table certificates add column if not exists cooperative_id uuid references cooperatives(id);

-- Backfill readings.cooperative_id from their meter where missing
update readings r
  set cooperative_id = m.cooperative_id
  from meters m
  where m.id = r.meter_id
    and r.cooperative_id is null;

create index if not exists meters_cooperative_id_idx on meters (cooperative_id);
create index if not exists readings_cooperative_id_idx on readings (cooperative_id);
create index if not exists certificates_cooperative_id_idx on certificates (cooperative_id);

-- Helper: resolve cooperative_id for a reading via its meter
create or replace function auth.reading_cooperative_id(reading_id uuid) returns uuid
  language sql stable
  as $$
    select coalesce(r.cooperative_id, m.cooperative_id)
    from readings r
    join meters m on m.id = r.meter_id
    where r.id = reading_id
  $$;

-- ── cooperatives ────────────────────────────────────────────────────────────
alter table cooperatives enable row level security;

-- Members see only cooperatives they belong to
create policy "members_select_own_cooperative" on cooperatives
  for select using (auth.is_cooperative_member(id));

-- Cooperative admins can update their own cooperative
create policy "coop_admins_update_own_cooperative" on cooperatives
  for update using (auth.is_cooperative_admin(id))
  with check (auth.is_cooperative_admin(id));

-- Platform admins (role = 'admin') can do anything
create policy "admin_all_cooperatives" on cooperatives
  for all using (auth.is_platform_admin());

-- ── meters ──────────────────────────────────────────────────────────────────
alter table meters enable row level security;

create policy "members_select_own_meters" on meters
  for select using (auth.is_cooperative_member(cooperative_id));

create policy "coop_admins_manage_own_meters" on meters
  for all using (auth.is_cooperative_admin(cooperative_id))
  with check (auth.is_cooperative_admin(cooperative_id));

create policy "admin_all_meters" on meters
  for all using (auth.is_platform_admin());

-- ── readings ─────────────────────────────────────────────────────────────────
alter table readings enable row level security;

-- Readings belong to a cooperative via their meter
create policy "members_select_own_readings" on readings
  for select using (
    auth.is_cooperative_member(
      coalesce(
        readings.cooperative_id,
        (select m.cooperative_id from meters m where m.id = readings.meter_id)
      )
    )
  );

create policy "coop_admins_manage_own_readings" on readings
  for all using (
    auth.is_cooperative_admin(
      coalesce(
        readings.cooperative_id,
        (select m.cooperative_id from meters m where m.id = readings.meter_id)
      )
    )
  )
  with check (
    auth.is_cooperative_admin(
      coalesce(
        readings.cooperative_id,
        (select m.cooperative_id from meters m where m.id = readings.meter_id)
      )
    )
  );

create policy "admin_all_readings" on readings
  for all using (auth.is_platform_admin());

-- ── certificates ─────────────────────────────────────────────────────────────
alter table certificates enable row level security;

create policy "members_select_own_certificates" on certificates
  for select using (auth.is_cooperative_member(cooperative_id));

create policy "coop_admins_manage_own_certificates" on certificates
  for all using (auth.is_cooperative_admin(cooperative_id))
  with check (auth.is_cooperative_admin(cooperative_id));

create policy "admin_all_certificates" on certificates
  for all using (auth.is_platform_admin());
