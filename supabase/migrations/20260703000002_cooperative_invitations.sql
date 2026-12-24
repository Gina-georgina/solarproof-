-- Migration: cooperative invitations + membership roles (#801)
--
-- Lets a cooperative admin invite additional operators by email. An invitee
-- receives a single-use token that expires after 48 hours; accepting it
-- creates (or links) their account and records a membership with a role:
--   admin  - full access (register meters, retire certificates, manage invites)
--   viewer - read-only (cannot register meters or retire certificates)
--
-- Only the SHA-256 hash of the token is stored. Both tables are accessed
-- exclusively through server-side API routes using the service role (see
-- docs/adr/007-supabase-service-role-usage.md), so RLS is enabled with no
-- policies: anon/authenticated clients can read or write nothing directly.
--
-- Note: roles live here, NOT in JWT app_metadata.role, because the existing RLS
-- helpers treat app_metadata.role = 'admin' as a platform-wide super user.

create table if not exists cooperative_members (
  cooperative_id uuid not null references cooperatives(id) on delete cascade,
  user_id        uuid not null,
  role           text not null check (role in ('admin', 'viewer')),
  invited_by     uuid,
  created_at     timestamptz not null default now(),
  primary key (cooperative_id, user_id)
);

create index if not exists idx_cooperative_members_user on cooperative_members (user_id);

create table if not exists cooperative_invitations (
  id             uuid primary key default gen_random_uuid(),
  cooperative_id uuid not null references cooperatives(id) on delete cascade,
  email          text not null,
  role           text not null check (role in ('admin', 'viewer')),
  token_hash     text not null unique,
  invited_by     uuid not null,
  expires_at     timestamptz not null,
  accepted_at    timestamptz,
  accepted_by    uuid,
  revoked_at     timestamptz,
  created_at     timestamptz not null default now(),
  constraint cooperative_invitations_email_lower check (email = lower(email))
);

create index if not exists idx_cooperative_invitations_coop
  on cooperative_invitations (cooperative_id, created_at desc);

-- At most one outstanding (not accepted, not revoked) invitation per email and
-- cooperative. Expired invitations are revoked by the API before re-inviting.
create unique index if not exists uq_cooperative_invitations_pending
  on cooperative_invitations (cooperative_id, email)
  where accepted_at is null and revoked_at is null;

alter table cooperative_members enable row level security;
alter table cooperative_invitations enable row level security;

comment on table cooperative_members is
  'Per-cooperative membership and role (admin | viewer). A user with no row for their JWT cooperative is treated as the legacy sole operator (admin).';
comment on table cooperative_invitations is
  'Email invitations to join a cooperative. token_hash = sha256(token); tokens expire after 48 hours and are single use.';
