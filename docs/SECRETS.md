# Secrets Management

This document describes how SolarProof manages secrets across all environments.

## Principle

No secrets are committed to the repository. Three tiers:

| Environment | Where secrets live |
|---|---|
| Local development | `apps/web/.env.local` (gitignored) |
| CI/CD (GitHub Actions) | GitHub Actions secrets |
| Production / Staging | Vercel environment variables |

---

## Required secrets

| Variable | Description | Environments |
|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | Supabase project URL | All |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Supabase public anon key | All |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase service-role key (server-side only) | All |
| `MINTER_SECRET_KEY` | Stellar secret key for the minter account | Local, CI, Staging |
| `MINTER_SECRET_ARN` | AWS Secrets Manager ARN for minter key | Production |
| `MINTER_PREVIOUS_SECRET_ARN` | ARN for previous key during rotation window | Production |
| `REDIS_URL` | Redis connection URL for job queue | All |
| `UPSTASH_REDIS_REST_URL` | Upstash REST URL for caching layer | Staging, Production |
| `UPSTASH_REDIS_REST_TOKEN` | Upstash REST token | Staging, Production |
| `NEXT_PUBLIC_ENERGY_TOKEN_ID` | Deployed energy_token contract ID | All |
| `NEXT_PUBLIC_AUDIT_REGISTRY_ID` | Deployed audit_registry contract ID | All |
| `NEXT_PUBLIC_COMMUNITY_GOVERNANCE_ID` | Deployed community_governance contract ID | All |
| `INTERNAL_BRIDGE_SECRET` | Shared secret for zero-trust auth between Next.js and the bridge service (sent as `X-Internal-Secret`) | All |
| `INTERNAL_BRIDGE_SECRET_ARN` | AWS Secrets Manager ARN for the bridge secret | Production |
| `INTERNAL_BRIDGE_PREVIOUS_SECRET_ARN` | ARN for previous bridge secret during rotation window | Production |

---

## Local development

1. Copy the template: `cp apps/web/.env.example apps/web/.env.local`
2. Fill in your values — never commit `.env.local`
3. `.env.local` and `.env.*.local` are listed in `.gitignore`

---

## GitHub Actions (CI/CD)

All secrets are stored in the repository's **Settings → Secrets and variables → Actions**.

Secrets used in CI (`.github/workflows/ci.yml`):

```
NEXT_PUBLIC_SUPABASE_URL
NEXT_PUBLIC_SUPABASE_ANON_KEY
SUPABASE_SERVICE_ROLE_KEY
MINTER_SECRET_KEY
INTERNAL_BRIDGE_SECRET
TURBO_TOKEN
TURBO_TEAM
```

Staging-specific secrets (environment: `staging`):

```
STAGING_SUPABASE_URL
STAGING_SUPABASE_ANON_KEY
STAGING_SUPABASE_SERVICE_ROLE_KEY
STAGING_MINTER_SECRET_KEY
STAGING_ENERGY_TOKEN_ID
STAGING_AUDIT_REGISTRY_ID
STAGING_COMMUNITY_GOVERNANCE_ID
STAGING_INTERNAL_BRIDGE_SECRET
VERCEL_TOKEN
VERCEL_ORG_ID
VERCEL_PROJECT_ID_STAGING
```

---

## Production (Vercel)

Set the following in the Vercel project's **Settings → Environment Variables** for the `production` environment:

- All `NEXT_PUBLIC_*` variables
- `SUPABASE_SERVICE_ROLE_KEY`
- `MINTER_SECRET_ARN` (points to AWS Secrets Manager; `MINTER_SECRET_KEY` is not used in production)
- `MINTER_PREVIOUS_SECRET_ARN` (set during the 24-hour key-rotation grace window)
- `INTERNAL_BRIDGE_SECRET_ARN` (points to AWS Secrets Manager; `INTERNAL_BRIDGE_SECRET` is not used in production)
- `INTERNAL_BRIDGE_PREVIOUS_SECRET_ARN` (set during the 24-hour bridge-secret rotation grace window)
- `AWS_REGION`
- `REDIS_URL`
- `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`
- `LOGTAIL_SOURCE_TOKEN`
- `CORS_ALLOWED_ORIGINS`

Production never uses a plaintext `MINTER_SECRET_KEY`. The key is fetched at runtime from AWS Secrets Manager via `MINTER_SECRET_ARN` (see `src/lib/secrets.ts`).

The bridge service requires the `X-Internal-Secret` header on every request, including internal routes. Next.js injects `INTERNAL_BRIDGE_SECRET` on all outbound bridge calls; the bridge validates it in constant time and rejects requests with a missing or mismatched secret. In production the secret is fetched at runtime from AWS Secrets Manager via `INTERNAL_BRIDGE_SECRET_ARN`.

---

## Key rotation

1. Generate a new Stellar keypair for the minter account.
2. Store the new key as a new secret version in AWS Secrets Manager.
3. Update `MINTER_SECRET_ARN` in Vercel to point to the new ARN.
4. Set `MINTER_PREVIOUS_SECRET_ARN` to the old ARN for 24 hours (allows in-flight transactions to complete).
5. After 24 hours, clear `MINTER_PREVIOUS_SECRET_ARN`.

### Bridge internal secret rotation

The `INTERNAL_BRIDGE_SECRET` follows the same rotation process:

1. Generate a new random secret (e.g. `openssl rand -hex 32`).
2. Store the new secret as a new secret version in AWS Secrets Manager.
3. Update `INTERNAL_BRIDGE_SECRET_ARN` in Vercel to point to the new ARN.
4. Set `INTERNAL_BRIDGE_PREVIOUS_SECRET_ARN` to the old ARN for 24 hours (the bridge accepts either the current or previous secret during this window so in-flight calls succeed).
5. After 24 hours, clear `INTERNAL_BRIDGE_PREVIOUS_SECRET_ARN`.

---

## Database column encryption (Supabase Vault / pgsodium)

Sensitive columns stored in Postgres are encrypted at rest using [pgsodium](https://github.com/michelp/pgsodium) through Supabase Vault. The current scope is:

| Table | Column | Notes |
|---|---|---|
| `webhooks` | `webhook_secret` | Per-webhook HMAC signing secret |
| `cooperative_notification_preferences` | `webhook_secret` | Per-cooperative notification signing secret |

### How it works

- Each secret is stored as a Vault secret (`vault.secrets`) and the table column holds only the Vault secret UUID (`vault_secret_id`), never the plaintext.
- Encryption/decryption is performed by pgsodium using the Vault root key. The root key is **never** stored in the database, in application code, or in environment variables — it lives in the Supabase-managed key store (or, for self-hosted instances, in the `PGSODIUM_ROOT_KEY` secret supplied to the Postgres container).
- Application code never reads `vault.secrets` directly. Decryption happens through the `SECURITY DEFINER` helper functions `public.decrypt_webhook_secret(secret_id uuid)` and `public.get_webhook_secret_for_webhook(webhook_id uuid)`, which are `EXECUTE`-granted only to `service_role` (and `authenticated` only where explicitly required by an RLS policy).
- The API layer decrypts on read. Plaintext is returned **only** from authenticated routes (see below); list/detail endpoints that do not need the secret return a masked value (`••••••••`) or omit the field entirely.

### API routes that decrypt secrets

| Route | Method | Who can call it | Returns plaintext? |
|---|---|---|---|
| `/api/webhooks/[id]/secret` | `GET` | Authenticated owner of the webhook (session + RLS) | Yes — single secret, audited |
| `/api/webhooks/[id]/rotate-secret` | `POST` | Authenticated owner of the webhook | Yes — returns the newly generated secret once |
| `/api/cooperatives/[id]/notification-preferences` | `GET` | Authenticated cooperative admin | Yes — only for the caller's own cooperative |
| `/api/cooperatives/[id]/notification-preferences` | `PATCH` | Authenticated cooperative admin | No — write-only; returns masked value |
| `/api/webhooks` (list) | `GET` | Authenticated owner | No — masked |
| `/api/webhooks/[id]/deliveries` | `GET` | Authenticated owner | No — masked |

All decrypting routes require a valid Supabase session, enforce RLS on the owning row, and log an audit entry (`audit_log` with action `secret.read`) including the actor, route, and resource ID. Secrets are never logged, never included in error responses, and never returned to unauthenticated or cross-tenant callers.

### Vault root key management

- **Managed Supabase projects:** the root key is generated and held by Supabase. No action is required; it is not visible to the project or to application code.
- **Self-hosted / staging:** the root key is provided to Postgres via the `PGSODIUM_ROOT_KEY` environment variable (or the `pgsodium.key` table when using the legacy key-loading path). Store it in AWS Secrets Manager under `PGSODIUM_ROOT_KEY_ARN` and inject it into the Postgres container at start-up. It must never be committed, logged, or placed in `.env.local`.
- **Access control:** only the database superuser / `pgsodium_keyholder` role may read the root key. Application roles (`anon`, `authenticated`, `service_role`) have no access to `pgsodium.key` or `vault.secrets` directly; they may only call the `SECURITY DEFINER` decrypt helpers. Revoke `ALL` on `vault.secrets` and `pgsodium.key` from `anon` and `authenticated` in every migration that touches them.

### Rotating the Vault root key

1. Take a database backup (the root key is required to decrypt existing ciphertext).
2. Generate a new root key (`openssl rand -base64 32`) and store it as a new version in AWS Secrets Manager (`PGSODIUM_ROOT_KEY_ARN`).
3. Run the pgsodium key-rotation procedure in a maintenance window:
   ```sql
   -- Re-encrypts all Vault secrets under the new root key.
   SELECT pgsodium.rotate_root_key('<new_root_key>');
   ```
   (On managed Supabase, use the dashboard's Vault key-rotation action instead; it performs the same re-encryption.)
4. Restart the Postgres instance so the new root key is loaded from the secret store.
5. Verify decryption of a sample webhook secret through the API route, then clear the old key version after the grace window.
6. If the root key is ever suspected compromised, rotate immediately and rotate every `webhook_secret` (see below) — rotating the root key alone does not invalidate previously exfiltrated plaintext.

### Rotating an individual webhook secret

1. Call `POST /api/webhooks/[id]/rotate-secret` (or the cooperative equivalent).
2. The handler generates a new random secret, writes it to Vault, updates `vault_secret_id`, and returns the plaintext **once**.
3. The old Vault secret is deleted after the response is sent; in-flight deliveries signed with the old secret fail verification, so notify integrators before rotating.

### Migrating existing plaintext rows

Migration `supabase/migrations/<timestamp>_encrypt_webhook_secrets.sql` performs the backfill:

1. Adds `vault_secret_id uuid` to `webhooks` and `cooperative_notification_preferences`.
2. For every row where `webhook_secret IS NOT NULL` and `vault_secret_id IS NULL`, creates a Vault secret (`vault.create_secret(webhook_secret, ...)`) and stores the returned UUID in `vault_secret_id`.
3. Nulls out the plaintext column (`UPDATE ... SET webhook_secret = NULL`) once the Vault secret is confirmed readable.
4. Drops the plaintext column in a follow-up migration after the application has been deployed reading from `vault_secret_id`.

Operational steps for running the migration:

1. Deploy the application version that reads `vault_secret_id` (backwards-compatible: falls back to the plaintext column if `vault_secret_id` is null).
2. Apply the migration in a transaction; the backfill is idempotent and safe to re-run.
3. Verify: `SELECT count(*) FROM webhooks WHERE webhook_secret IS NOT NULL AND vault_secret_id IS NULL;` must return `0`.
4. Spot-check decryption via `SELECT public.decrypt_webhook_secret(vault_secret_id) FROM webhooks LIMIT 1;` as `service_role`.
5. Apply the follow-up migration that drops the plaintext columns.
6. Confirm no application code references the dropped columns (`grep -r webhook_secret apps/`).

### Local development

Local Supabase (`supabase start`) ships with Vault enabled and a development root key. No extra configuration is needed; the migration runs as part of `supabase db reset`. Never copy a production root key into a local environment.

---

## Secret scanning

GitHub secret scanning is enabled on this repository. Pre-commit hooks run [gitleaks](https://github.com/gitleaks/gitleaks) to catch accidental secret commits before they reach the remote. See `.gitleaks.toml` and `.pre-commit-config.yaml`.
