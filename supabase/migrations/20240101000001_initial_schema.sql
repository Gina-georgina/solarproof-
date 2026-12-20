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

-- Migration 002: harden meter registration (#864)
-- pubkey_hex must be globally unique so one cooperative cannot verify
-- another cooperative's readings by reusing the same Ed25519 public key.

do $$
declare
  dup_keys text;
begin
  select string_agg(pubkey_hex, ', ')
    into dup_keys
  from (
    select pubkey_hex
    from meters
    group by pubkey_hex
    having count(*) > 1
  ) d;

  if dup_keys is not null then
    raise exception 'Cannot add global UNIQUE constraint on meters.pubkey_hex: duplicate public keys found: %', dup_keys;
  end if;
end $$;

alter table meters
  add constraint meters_pubkey_hex_key unique (pubkey_hex);
