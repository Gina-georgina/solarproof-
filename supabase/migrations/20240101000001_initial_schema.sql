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
  pubkey_hex text not null,   -- Ed25519 public key (64 hex chars = 32 bytes)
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

-- Migration 002: GS1 Digital Link, energy type, and onboarding checklist
-- See docs/DATABASE.md for the documented schema.

-- (a) GS1 Digital Link URI for each certificate.
-- Format: https://id.gs1.org/01/<gtin>/21/<cert_id>
-- Nullable: existing rows have no GTIN yet; backfill once a GTIN is assigned
-- (e.g. update certificates set gs1_link = 'https://id.gs1.org/01/' || gtin || '/21/' || id).
alter table certificates
  add column if not exists gs1_link text;

comment on column certificates.gs1_link is
  'GS1 Digital Link URI: https://id.gs1.org/01/<gtin>/21/<cert_id>';

-- (b) Energy type enum and columns on meters and certificates.
do $$
begin
  if not exists (select 1 from pg_type where typname = 'energy_type') then
    create type energy_type as enum ('solar', 'wind', 'hydro', 'biomass');
  end if;
end
$$;

alter table meters
  add column if not exists energy_type energy_type not null default 'solar';

alter table certificates
  add column if not exists energy_type energy_type not null default 'solar';

-- (c) Server-side onboarding checklist completion, per cooperative.
-- Stores the 5 checklist steps as a jsonb object keyed by step id, e.g.
-- {"register_meter": true, "submit_reading": false, ...}
alter table cooperatives
  add column if not exists onboarding_steps jsonb not null default '{}'::jsonb;

comment on column cooperatives.onboarding_steps is
  'Per-cooperative onboarding checklist completion state (5 steps, keyed by step id)';
