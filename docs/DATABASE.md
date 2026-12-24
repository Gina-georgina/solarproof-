# Database Schema

## Migration 001

```sql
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
  expires_at timestamptz,   -- nullable; null = never expires
  retired boolean not null default false,
  retired_at timestamptz,
  retired_by text
);
```

## Migration 003 — GS1 Digital Link, energy types, onboarding

```sql
-- GS1 Digital Link URI for each certificate
-- Format: https://id.gs1.org/01/<gtin>/21/<cert_id>
alter table certificates add column gs1_link text;

-- Energy type enum (solar, wind, hydro, biomass)
create type energy_type as enum ('solar', 'wind', 'hydro', 'biomass');

alter table meters add column energy_type energy_type not null default 'solar';
alter table certificates add column energy_type energy_type not null default 'solar';

-- Per-cooperative onboarding checklist completion state (server-side)
create table cooperative_onboarding (
  cooperative_id uuid primary key references cooperatives(id) on delete cascade,
  steps jsonb not null default '{}'::jsonb,   -- e.g. {"register_meter": true, "submit_reading": false, ...}
  completed_at timestamptz,                   -- set when all steps are complete
  updated_at timestamptz not null default now()
);
```

Indexes added with this migration:

```sql
create index on certificates(gs1_link);
create index on certificates(energy_type);
create index on meters(energy_type);
```

RLS notes:

- `cooperative_onboarding` has RLS enabled. `member` may SELECT/INSERT/UPDATE own row (via `cooperative_id`); `admin` and `service_role` have full access; `anon` is denied.
- `certificates.gs1_link` and `energy_type` columns inherit the existing `certificates` RLS policies (no policy changes required).
- `meters.energy_type` inherits the existing `meters` RLS policies (no policy changes required).

## Migration 002 — indexes

```sql
create index on meters(cooperative_id);
create index on readings(meter_id);
create index on readings(reading_hash);
create index on certificates(cooperative_id);
create index on certificates(reading_hash);
create index on certificates(mint_tx_hash);
create index on certificates(expires_at);
```

---

## RLS Policy Matrix

Row Level Security is enabled on all tables. The API uses the Supabase **service role key** (bypasses RLS entirely) for server-side operations. Direct client connections use a JWT carrying `app_metadata.cooperative_id` and `app_metadata.role`.

**Role definitions used in this matrix:**

| Role | Description |
|---|---|
| `member` | Authenticated operator; JWT carries `cooperative_id` |
| `admin` | Authenticated operator with `role = 'admin'` in JWT |
| `service_role` | Server-side API key; bypasses RLS |
| `anon` | Unauthenticated request |

Legend: ✅ allowed · ❌ denied · `own` = rows belonging to the caller's cooperative only

### Core tables

| Table | Role | SELECT | INSERT | UPDATE | DELETE | Notes |
|---|---|---|---|---|---|---|
| `cooperatives` | member | ✅ own | ❌ | ❌ | ❌ | Read own cooperative row |
| `cooperatives` | admin | ✅ all | ✅ | ✅ | ✅ | Full access |
| `cooperatives` | service_role | ✅ all | ✅ | ✅ | ✅ | Bypasses RLS |
| `cooperatives` | anon | ❌ | ❌ | ❌ | ❌ | |
| `meters` | member | ✅ own | ❌ | ❌ | ❌ | Via `cooperative_id` join |
| `meters` | admin | ✅ all | ✅ | ✅ | ✅ | |
| `meters` | service_role | ✅ all | ✅ | ✅ | ✅ | |
| `meters` | anon | ❌ | ❌ | ❌ | ❌ | |
| `readings` | member | ✅ own | ❌ | ❌ | ❌ | Via `meter_id → cooperative_id` |
| `readings` | admin | ✅ all | ✅ | ✅ | ✅ | |
| `readings` | service_role | ✅ all | ✅ | ✅ | ✅ | |
| `readings` | anon | ❌ | ❌ | ❌ | ❌ | |
| `certificates` | member | ✅ own | ❌ | ❌ | ❌ | Via `cooperative_id` |
| `certificates` | admin | ✅ all | ✅ | ✅ | ✅ | |
| `certificates` | service_role | ✅ all | ✅ | ✅ | ✅ | |
| `certificates` | anon | ❌ | ❌ | ❌ | ❌ | |

### Marketplace

| Table | Role | SELECT | INSERT | UPDATE | DELETE | Notes |
|---|---|---|---|---|---|---|
| `marketplace_listings` | member | ✅ active + own | ✅ own | ✅ own | ✅ own | Active listings visible to all operators |
| `marketplace_listings` | admin | ✅ all | ✅ | ✅ | ✅ | |
| `marketplace_listings` | service_role | ✅ all | ✅ | ✅ | ✅ | |
| `marketplace_listings` | anon | ❌ | ❌ | ❌ | ❌ | |

### Audit log

| Table | Role | SELECT | INSERT | UPDATE | DELETE | Notes |
|---|---|---|---|---|---|---|
| `audit_log` | member | ❌ | ❌ | ❌ | ❌ | Write via service_role only |
| `audit_log` | admin | ✅ all | ✅ | ❌ | ❌ | Append-only; UPDATE/DELETE blocked by rule |
| `audit_log` | service_role | ✅ all | ✅ | ❌ | ❌ | Append-only |
| `audit_log` | anon | ❌ | ❌ | ❌ | ❌ | |
| `audit_logs` | member | ❌ | ❌ | ❌ | ❌ | Service role only |
| `audit_logs` | service_role | ✅ all | ✅ | ❌ | ❌ | Append-only; UPDATE/DELETE revoked |
| `audit_logs` | anon | ❌ | ❌ | ❌ | ❌ | |

### Session and webhook tables

| Table | Role | SELECT | INSERT | UPDATE | DELETE | Notes |
|---|---|---|---|---|---|---|
| `operator_sessions` | member | ❌ | ❌ | ❌ | ❌ | Service role only |
| `operator_sessions` | service_role | ✅ all | ✅ | ✅ | ✅ | Manages refresh token rotation |
| `webhook_endpoints` | member | ✅ own | ✅ own | ✅ own | ✅ own | Via `cooperative_id` |
| `webhook_endpoints` | admin | ✅ all | ✅ | ✅ | ✅ | |
| `webhook_endpoints` | service_role | ✅ all | ✅ | ✅ | ✅ | |
| `webhook_logs` | member | ✅ own | ❌ | ❌ | ❌ | Via endpoint → cooperative |
| `webhook_logs` | service_role | ✅ all | ✅ | ✅ | ✅ | Delivery retries managed server-side |

### Notification tables

| Table | Role | SELECT | INSERT | UPDATE | DELETE | Notes |
|---|---|---|---|---|---|---|
| `notification_preferences` | member | ✅ own | ✅ own | ✅ own | ✅ own | Via `cooperative_members` membership |
| `notification_preferences` | service_role | ✅ all | ✅ | ✅ | ✅ | |
| `notifications` | member | ✅ own | ✅ own | ✅ own | ✅ own | Via `cooperative_members` membership |
| `notifications` | service_role | ✅ all | ✅ | ✅ | ✅ | |
| `notification_deliveries` | member | ✅ own | ✅ own | ✅ own | ✅ own | Via notification → cooperative |
| `notification_deliveries` | service_role | ✅ all | ✅ | ✅ | ✅ | Retry state managed server-side |

> **Maintenance note:** Update this matrix in every PR that adds or modifies a migration. The security lead must review and sign off any change that widens access (adds a ✅ or relaxes a scope). Migrations that add new tables without RLS policies will fail the `validate-rls` CI check.

---

## RLS Policy Inventory

This inventory lists every table with Row Level Security enabled, the exact policy names defined in the migrations, the roles each policy applies to, and the `USING` / `WITH CHECK` expressions. Helper predicates referenced below are defined in `20240101000003_rls.sql` and `20260531000003_rls_policies.sql`:

| Helper | Definition |
|---|---|
| `current_cooperative_id()` | `(auth.jwt() -> 'app_metadata' ->> 'cooperative_id')::uuid` |
| `is_admin()` | `coalesce((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin', false)` |
| `is_member()` | `auth.role() = 'authenticated' and current_cooperative_id() is not null` |

All policies are `PERMISSIVE` and scoped `TO authenticated` unless noted. `anon` is never granted a policy on any table, so every `anon` query returns zero rows (or is rejected outright when the table has no `anon` grant).

### `cooperatives`

| Policy | Command | Roles | USING | WITH CHECK |
|---|---|---|---|---|
| `cooperatives_select_own` | SELECT | authenticated | `id = current_cooperative_id()` | — |
| `cooperatives_admin_all` | ALL | authenticated | `is_admin()` | `is_admin()` |

### `meters`

| Policy | Command | Roles | USING | WITH CHECK |
|---|---|---|---|---|
| `meters_select_own` | SELECT | authenticated | `cooperative_id = current_cooperative_id()` | — |
| `meters_admin_all` | ALL | authenticated | `is_admin()` | `is_admin()` |

### `readings`

| Policy | Command | Roles | USING | WITH CHECK |
|---|---|---|---|---|
| `readings_select_own` | SELECT | authenticated | `exists (select 1 from meters m where m.id = readings.meter_id and m.cooperative_id = current_cooperative_id())` | — |
| `readings_admin_all` | ALL | authenticated | `is_admin()` | `is_admin()` |

**Confirmation (issue #904):** the `readings_select_own` policy scopes every SELECT to rows whose `meter_id` resolves to a `meters` row owned by the caller's cooperative (`meter_id → meters.cooperative_id = current_cooperative_id()`). There is no policy for `anon`, so an unauthenticated request using the anon key receives **zero rows** from `readings`, including rows belonging to other cooperatives. This is covered by the regression test in `supabase/tests/readings_rls.test.sql` (run with `supabase db test`).

### `certificates`

| Policy | Command | Roles | USING | WITH CHECK |
|---|---|---|---|---|
| `certificates_select_own` | SELECT | authenticated | `cooperative_id = current_cooperative_id()` | — |
| `certificates_admin_all` | ALL | authenticated | `is_admin()` | `is_admin()` |

### `marketplace_listings`

| Policy | Command | Roles | USING | WITH CHECK |
|---|---|---|---|---|
| `marketplace_listings_select_active_or_own` | SELECT | authenticated | `status = 'active' or cooperative_id = current_cooperative_id()` | — |
| `marketplace_listings_insert_own` | INSERT | authenticated | — | `cooperative_id = current_cooperative_id()` |
| `marketplace_listings_update_own` | UPDATE | authenticated | `cooperative_id = current_cooperative_id()` | `cooperative_id = current_cooperative_id()` |
| `marketplace_listings_delete_own` | DELETE | authenticated | `cooperative_id = current_cooperative_id()` | — |
| `marketplace_listings_admin_all` | ALL | authenticated | `is_admin()` | `is_admin()` |

### `audit_log`

| Policy | Command | Roles | USING | WITH CHECK |
|---|---|---|---|---|
| `audit_log_admin_select` | SELECT | authenticated | `is_admin()` | — |
| `audit_log_admin_insert` | INSERT | authenticated | — | `is_admin()` |

No UPDATE or DELETE policy exists; the table is append-only and those commands are revoked from all non-service roles.

### `audit_logs`

| Policy | Command | Roles | USING | WITH CHECK |
|---|---|---|---|---|
| `audit_logs_admin_select` | SELECT | authenticated | `is_admin()` | — |
| `audit_logs_admin_insert` | INSERT | authenticated | — | `is_admin()` |

Append-only: UPDATE/DELETE are revoked; service role writes bypass RLS.

### `operator_sessions`

| Policy | Command | Roles | USING | WITH CHECK |
|---|---|---|---|---|
| `operator_sessions_deny_all` | ALL | authenticated, anon | `false` | `false` |

Service role only; refresh token rotation is managed server-side.

### `webhook_endpoints`

| Policy | Command | Roles | USING | WITH CHECK |
|---|---|---|---|---|
| `webhook_endpoints_own_all` | ALL | authenticated | `cooperative_id = current_cooperative_id()` | `cooperative_id = current_cooperative_id()` |
| `webhook_endpoints_admin_all` | ALL | authenticated | `is_admin()` | `is_admin()` |

### `webhook_logs`

| Policy | Command | Roles | USING | WITH CHECK |
|---|---|---|---|---|
| `webhook_logs_select_own` | SELECT | authenticated | `exists (select 1 from webhook_endpoints e where e.id = webhook_logs.endpoint_id and e.cooperative_id = current_cooperative_id())` | — |
| `webhook_logs_admin_all` | ALL | authenticated | `is_admin()` | `is_admin()` |

### `notification_preferences`

| Policy | Command | Roles | USING | WITH CHECK |
|---|---|---|---|---|
| `notification_preferences_own_all` | ALL | authenticated | `exists (select 1 from cooperative_members cm where cm.cooperative_id = notification_preferences.cooperative_id and cm.user_id = auth.uid())` | same expression |

### `notifications`

| Policy | Command | Roles | USING | WITH CHECK |
|---|---|---|---|---|
| `notifications_own_all` | ALL | authenticated | `exists (select 1 from cooperative_members cm where cm.cooperative_id = notifications.cooperative_id and cm.user_id = auth.uid())` | same expression |

### `notification_deliveries`

| Policy | Command | Roles | USING | WITH CHECK |
|---|---|---|---|---|
| `notification_deliveries_own_all` | ALL | authenticated | `exists (select 1 from notifications n join cooperative_members cm on cm.cooperative_id = n.cooperative_id where n.id = notification_deliveries.notification_id and cm.user_id = auth.uid())` | same expression |

### `idempotency_keys`, `jobs`, `retention_policy`, `revoked_tokens`

These operational tables have RLS enabled with **no policies for `authenticated` or `anon`** (deny-by-default). Only the service role key can read or write them.
=======

---

## Migration Reference

| Migration file | Purpose |
|---|---|
| `20240101000001_initial_schema.sql` | Core tables: `cooperatives`, `meters`, `readings`, `certificates` |
| `20240101000002_indexes.sql` | Performance indexes on core tables |
| `20240101000003_rls.sql` | RLS policies for core tables + `marketplace_listings` |
| `20240101000005_audit_log.sql` | `audit_log` append-only table |
| `20240101000005_idempotency_keys.sql` | Idempotency key deduplication |
| `20240101000005_jobs.sql` | Background job queue |
| `20240101000005_certificate_retirement.sql` | Certificate retirement fields |
| `20240101000005_retention_policy.sql` | Data retention configuration |
| `20240101000006_webhooks.sql` | `webhook_endpoints` and `webhook_logs` |
| `20240101000007_notifications.sql` | `notification_preferences`, `notifications`, `notification_deliveries` with RLS |
| `20260426000007_operator_sessions.sql` | `operator_sessions` for JWT refresh rotation |
| `20260427000008_meter_name_mint_diagnosis.sql` | Meter display name and mint diagnosis fields |
| `20260428000009_perf_indexes.sql` | Additional performance indexes |
| `20260530000009_meter_revocation.sql` | `revoked_at` and `revocation_reason` on `meters` |
| `20260531000003_rls_policies.sql` | Refined RLS policies (member/admin separation) |
| `20260601000000_create_audit_logs.sql` | `audit_logs` table (service-role-only, append-only) |
| `20260601000009_multi_meter_support.sql` | Multi-meter per cooperative support |
| `20260601000009_operator_suspended.sql` | Operator suspension flag |
| `20260601000009_revoked_tokens.sql` | Revoked token tracking |
| `20260601000010_pg_stat_statements.sql` | Enables `pg_stat_statements` for query performance monitoring |

---

## Query Performance Monitoring

Slow queries are invisible without `pg_stat_statements`. This section documents how the extension is enabled, how the slow query panel is configured, and how alerts and reviews are handled.

### 1. Enable `pg_stat_statements`

The extension is enabled by migration `20260601000010_pg_stat_statements.sql`:

```sql
create extension if not exists pg_stat_statements;
```

In the Supabase Dashboard, confirm it is active under **Database → Extensions → `pg_stat_statements`** (or **Project Settings → Database → Extensions**). The extension must also be listed in `shared_preload_libraries`; on Supabase hosted projects this is configured automatically when the extension is enabled from the Dashboard. If the setting is missing, add it under **Project Settings → Database → Connection pooling / Postgres config** and restart the database.

Verify with:

```sql
select extname, extversion from pg_extension where extname = 'pg_stat_statements';
```

### 2. Supabase Dashboard slow query panel

Configure the panel under **Reports → Query Performance** (also reachable via **Database → Query Performance**):

- **Time range:** last 24 hours by default; use 7 days for weekly reviews.
- **Sort by:** `mean_exec_time` (descending) to surface the slowest queries.
- **Filter:** exclude internal `pg_catalog` / `information_schema` queries.
- **Threshold:** highlight queries with `mean_exec_time > 100 ms`.

The same data is available directly via SQL:

```sql
select
  queryid,
  calls,
  round(mean_exec_time::numeric, 2) as mean_ms,
  round(percentile_cont(0.95) within group (order by total_exec_time / calls)::numeric, 2) as p95_ms,
  round(total_exec_time::numeric, 2) as total_ms,
  left(query, 120) as query_snippet
from pg_stat_statements
where query not ilike '%pg_stat_statements%'
order by mean_exec_time desc
limit 20;
```

### 3. Alerting: p95 > 100 ms

An alert fires a **Sentry** event and a **Slack** notification whenever any query's p95 execution time exceeds **100 ms**.

- **Source:** scheduled check (every 5 minutes) querying `pg_stat_statements` for queries with `p95_ms > 100` and `calls >= 10` (to ignore one-off statements).
- **Sentry:** reported as a warning-level event tagged `component:database`, `check:slow_query_p95`, with the query fingerprint and p95 value in the extra payload.
- **Slack:** posted to the `#alerts-db` channel with the query snippet, p95, call count, and a link to the Sentry event.
- **Deduplication:** alerts are keyed by `queryid` and suppressed for 1 hour after firing to avoid noise.

The alert rule is defined alongside the other monitoring configuration and must not be disabled without sign-off from the on-call lead.

### 4. Weekly review of the top-5 slowest queries

After the first week of monitoring (and weekly thereafter):

1. Export the top-5 queries by `mean_exec_time` from the Dashboard panel (or the SQL above).
2. For each query, run `explain (analyze, buffers)` against representative data.
3. Identify missing or unused indexes; add indexes via a new migration (never ad-hoc in production).
4. Re-check the query after the migration and record the before/after p95 in the PR description.
5. Update this document and the Migration Reference table if a new index migration is added.

Any query that remains above 100 ms p95 after indexing should be reviewed for query rewriting, pagination, or caching.
