-- Migration: Energy Web bridge via Supabase realtime (#918)
--
-- apps/bridge subscribes to certificate INSERT/UPDATE events and issues an
-- ERC-1888 token on Energy Web Chain for each new certificate (best effort).
-- This migration:
--   1. publishes `certificates` on the `supabase_realtime` publication, and
--   2. adds columns so a failed issuance is diagnosable and countable.
-- The token id itself is stored in erc1888_token_id (20260701000000_erc1888_bridge.sql).

alter table public.certificates
  add column if not exists erc1888_last_error text,
  add column if not exists erc1888_attempts integer not null default 0;

comment on column public.certificates.erc1888_last_error is
  'Last ERC-1888 issuance error recorded by the bridge (truncated); cleared once issued.';
comment on column public.certificates.erc1888_attempts is
  'Number of ERC-1888 issuance attempts made by the bridge.';

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
        where pubname = 'supabase_realtime'
          and schemaname = 'public'
          and tablename = 'certificates'
     ) then
    alter publication supabase_realtime add table public.certificates;
  end if;
end;
$$;
