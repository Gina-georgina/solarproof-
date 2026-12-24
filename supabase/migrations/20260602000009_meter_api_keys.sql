-- Migration 009: API keys for meter device authentication (#131)
--
-- Each meter is issued a unique random API key on registration.
-- The key is validated by the readings endpoint before Ed25519 signature check.
-- Keys can be rotated (new key generated) without changing the Ed25519 keypair.
-- Revoking a key (setting it NULL) immediately rejects submissions from that meter.
--
-- API keys also carry an expiry (expires_at). Expired keys are rejected with
-- HTTP 401 on every reading submission. Keys should be rotated before expiry;
-- notifications are sent 7 days before expiry.

alter table meters
  add column api_key text unique;

-- Backfill existing meters with generated keys
update meters
  set api_key = 'mk_' || encode(gen_random_bytes(32), 'hex')
  where api_key is null;

-- Enforce NOT NULL going forward
alter table meters
  alter column api_key set not null;

-- Add API key expiry column (nullable initially for backfill)
alter table meters
  add column expires_at timestamptz;

-- Backfill existing keys with a default expiry of 90 days from now
update meters
  set expires_at = now() + interval '90 days'
  where expires_at is null;

-- Enforce NOT NULL going forward
alter table meters
  alter column expires_at set not null;

-- Index for efficient expiry queries (e.g. finding keys expiring soon)
create index idx_meters_expires_at on meters (expires_at);

comment on column meters.api_key is
  'API key issued to the meter device. Validated before Ed25519 signature check. Rotate via PATCH /api/meters/{id}/rotate-key. Set to empty string to revoke. Keys expire per expires_at and expired keys are rejected with HTTP 401.';

comment on column meters.expires_at is
  'Expiry timestamp for the meter API key. Expired keys are rejected with HTTP 401 on every reading submission. Notifications are sent 7 days before expiry.';

-- Public (non-operator) read-only API keys (#871)
--
-- Third-party developers (auditors, marketplaces) can be issued a read-only
-- API key scoped to a single cooperative. Keys are stored hashed (SHA-256 of
-- the raw key); the raw key is only shown once at creation time. Keys grant
-- access only to GET /api/v1/certificates and GET /api/v1/verify and are
-- rate limited to 100 requests/minute per key. Revoking a key sets revoked_at
-- and immediately rejects further requests.

create table api_keys (
  id uuid primary key default gen_random_uuid(),
  cooperative_id uuid not null references cooperatives (id) on delete cascade,
  key_hash text not null unique,
  key_prefix text not null,
  scopes text[] not null default array['certificates:read', 'verify:read'],
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  constraint api_keys_scopes_read_only check (
    scopes <@ array['certificates:read', 'verify:read']
  )
);

-- Lookup by hash is the hot path for every authenticated request
create index idx_api_keys_key_hash on api_keys (key_hash);

-- Listing / revoking keys per cooperative
create index idx_api_keys_cooperative_id on api_keys (cooperative_id);

-- Partial index for active (non-revoked) keys
create index idx_api_keys_active on api_keys (cooperative_id)
  where revoked_at is null;

comment on table api_keys is
  'Public read-only API keys for third-party access to certificate data (#871). Raw keys are never stored; only the SHA-256 hash is persisted.';

comment on column api_keys.key_hash is
  'SHA-256 hex digest of the raw API key. Used for lookup on incoming requests.';

comment on column api_keys.key_prefix is
  'Short non-secret prefix of the raw key (e.g. pk_live_ab12) shown in the admin UI to help identify keys.';

comment on column api_keys.scopes is
  'Allowed scopes for the key. Restricted to read-only scopes: certificates:read and verify:read.';

comment on column api_keys.revoked_at is
  'When set, the key is revoked and all requests using it are rejected with HTTP 401.';

comment on column api_keys.last_used_at is
  'Last time the key successfully authenticated a request. Updated asynchronously.';