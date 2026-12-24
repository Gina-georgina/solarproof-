-- Migration 001: initial schema
-- Matches the schema documented in docs/DATABASE.md

create table cooperatives (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  admin_address text not null,
  created_at timestamptz not null default now()
);

create table meters (
  id uuid primary key default gen_random_uuid(),
  cooperative_id uuid not null references cooperatives(id) on delete cascade,
  serial_number text not null unique,
  pubkey_hex text not null unique,   -- Ed25519 public key (64 hex chars = 32 bytes), globally unique
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table readings (
  id uuid primary key default gen_random_uuid(),
  meter_id uuid not null references meters(id) on delete cascade,
  kwh numeric(12,4) not null check (kwh > 0),
  timestamp timestamptz not null,
  reading_hash text not null unique,   -- SHA-256 hex
  signature_hex text not null,         -- Ed25519 signature hex (128 chars)
  anchor_tx_hash text,
  mint_tx_hash text,
  anchored boolean not null default false,
  minted boolean not null default false
);

create table certificates (
  id uuid primary key default gen_random_uuid(),
  cooperative_id uuid not null references cooperatives(id) on delete cascade,
  reading_id uuid not null references readings(id),
  reading_hash text not null,
  anchor_tx_hash text not null,
  mint_tx_hash text not null unique,
  kwh numeric(12,4) not null,
  issued_at timestamptz not null default now(),
  retired boolean not null default false,
  retired_at timestamptz,
  retired_by text
);

-- Realtime: broadcast certificate INSERT/UPDATE events to cooperative-scoped channels.
-- Clients subscribe with a filter such as:
--   supabase.channel(`certificates:${cooperativeId}`)
--     .on('postgres_changes', {
--       event: '*',
--       schema: 'public',
--       table: 'certificates',
--       filter: `cooperative_id=eq.${cooperativeId}`,
--     }, handler)
--     .subscribe();
-- RLS below ensures only rows for the authenticated user's cooperative are visible,
-- so broadcasts are scoped to the matching cooperative_id channel.
alter publication supabase_realtime add table certificates;

alter table certificates enable row level security;

create policy "certificates_select_own_cooperative"
  on certificates
  for select
  to authenticated
  using (
    cooperative_id = (
      select cooperative_id
      from cooperative_members
      where user_id = auth.uid()
    )
  );
