-- Migration 006: webhook endpoints and delivery logs

create table webhook_endpoints (
  id           uuid        primary key default gen_random_uuid(),
  cooperative_id uuid      not null references cooperatives(id) on delete cascade,
  url          text        not null,
  secret       text        not null,  -- used for HMAC-SHA256 signing
  events       text[]      not null,  -- e.g. '{anchor,mint,retire}'
  active       boolean     not null default true,
  created_at   timestamptz not null default now()
);

create index on webhook_endpoints(cooperative_id);

create table webhook_logs (
  id           uuid        primary key default gen_random_uuid(),
  endpoint_id  uuid        not null references webhook_endpoints(id) on delete cascade,
  event        text        not null,
  payload      jsonb       not null,
  status       text        not null,  -- 'delivered' | 'failed'
  attempts     int         not null default 0,
  response_status int,
  created_at   timestamptz not null default now()
);

create index on webhook_logs(endpoint_id);
-- Purge logs older than 30 days via a scheduled job or pg_cron
create index on webhook_logs(created_at);

-- ---------------------------------------------------------------------------
-- #861: Supabase Vault (pgsodium) encryption for webhook secrets
-- ---------------------------------------------------------------------------
-- Plaintext `secret` values are migrated into Vault (`vault.secrets`) and the
-- plaintext column is dropped. The API layer reads the decrypted value only
-- through authenticated routes; see docs/SECRETS.md for key management.

create extension if not exists pgsodium;
create extension if not exists supabase_vault;

-- Reference to the Vault secret holding the HMAC-SHA256 signing key.
alter table webhook_endpoints
  add column if not exists secret_id uuid;

-- Encrypt a plaintext secret into Vault and return the secret id.
-- SECURITY DEFINER so the migration/API role can write to vault.secrets.
create or replace function public.vault_encrypt_secret(p_secret text, p_name text)
returns uuid
language plpgsql
security definer
set search_path = public, vault, extensions
as $$
declare
  v_id uuid;
begin
  if p_secret is null then
    return null;
  end if;

  select id into v_id
  from vault.secrets
  where name = p_name
  limit 1;

  if v_id is not null then
    perform vault.update_secret(v_id, p_secret, p_name);
    return v_id;
  end if;

  v_id := vault.create_secret(p_secret, p_name);
  return v_id;
end;
$$;

-- Decrypt a Vault secret by id. Returns null when the id is null or missing.
create or replace function public.vault_decrypt_secret(p_secret_id uuid)
returns text
language sql
security definer
set search_path = public, vault, extensions
as $$
  select decrypted_secret
  from vault.decrypted_secrets
  where id = p_secret_id
  limit 1;
$$;

revoke all on function public.vault_encrypt_secret(text, text) from public;
revoke all on function public.vault_decrypt_secret(uuid) from public;
grant execute on function public.vault_encrypt_secret(text, text) to service_role;
grant execute on function public.vault_decrypt_secret(uuid) to service_role;

-- Migrate existing plaintext secrets into Vault (idempotent).
do $$
declare
  r record;
  v_secret_id uuid;
begin
  for r in
    select id, secret
    from webhook_endpoints
    where secret is not null
      and secret_id is null
  loop
    v_secret_id := public.vault_encrypt_secret(
      r.secret,
      'webhook_endpoint:' || r.id::text
    );
    update webhook_endpoints
      set secret_id = v_secret_id
      where id = r.id;
  end loop;
end;
$$;

-- Drop the plaintext column now that all rows are encrypted.
alter table webhook_endpoints
  drop column if exists secret;

create index if not exists webhook_endpoints_secret_id_idx
  on webhook_endpoints(secret_id);

-- ---------------------------------------------------------------------------
-- cooperative_notification_preferences.webhook_secret (if the table exists)
-- ---------------------------------------------------------------------------
do $$
begin
  if to_regclass('public.cooperative_notification_preferences') is not null then
    execute 'alter table cooperative_notification_preferences
               add column if not exists webhook_secret_id uuid';

    declare
      r record;
      v_secret_id uuid;
    begin
      for r in
        execute 'select id, webhook_secret
                 from cooperative_notification_preferences
                 where webhook_secret is not null
                   and webhook_secret_id is null'
      loop
        v_secret_id := public.vault_encrypt_secret(
          r.webhook_secret,
          'cooperative_notification_preferences:' || r.id::text
        );
        execute 'update cooperative_notification_preferences
                   set webhook_secret_id = $1
                   where id = $2'
          using v_secret_id, r.id;
      end loop;
    end;

    execute 'alter table cooperative_notification_preferences
               drop column if exists webhook_secret';

    execute 'create index if not exists cooperative_notification_preferences_webhook_secret_id_idx
               on cooperative_notification_preferences(webhook_secret_id)';
  end if;
end;
$$;