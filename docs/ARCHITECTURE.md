# Architecture Diagram & Component Overview

## System Architecture

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                              SolarProof System                              │
└─────────────────────────────────────────────────────────────────────────────┘

  Smart Meter (Ed25519 keypair)
        │
        │  POST /api/readings  { meter_id, kwh, timestamp, signature_hex }
        │
        ▼
  ┌─────────────────────────────────────────────────────────────────────────┐
  │                        SolarProof API  (Next.js 15)                     │
  │                                                                         │
  │  Route handlers (apps/web/src/app/api/)                                 │
  │  ┌───────────────┐  ┌──────────────────┐  ┌─────────────────────────┐  │
  │  │ POST /readings│  │ GET  /certificates│  │ GET  /api/health        │  │
  │  │               │  │                  │  │                         │  │
  │  │ 1. Verify     │  │ Filter by date,  │  │ Returns { status: ok }  │  │
  │  │    Ed25519 sig│  │ meter, page      │  │ Used by smoke tests     │  │
  │  │ 2. Anchor hash│  │ CSV export       │  └─────────────────────────┘  │
  │  │    on Stellar │  └──────────────────┘                               │
  │  │ 3. Mint token │  ┌──────────────────────────────┐                   │
  │  │ 4. Store cert │  │ POST /certificates/[id]/retire│                  │
  │  └───────────────┘  └──────────────────────────────┘                   │
  │                                                                         │
  │  Shared libraries (apps/web/src/lib/)                                   │
  │  ┌────────────┐  ┌────────────┐  ┌────────────┐  ┌──────────────────┐  │
  │  │ stellar.ts │  │supabase.ts │  │  crypto.ts │  │    cache.ts      │  │
  │  │            │  │            │  │            │  │                  │  │
  │  │ anchorRead.│  │ Service +  │  │ Ed25519    │  │ Redis-backed     │  │
  │  │ mintCerts  │  │ anon client│  │ reading    │  │ cert invalidation│  │
  │  │ retireCert │  │ (Supabase) │  │ hash       │  │                  │  │
  │  └────────────┘  └────────────┘  └────────────┘  └──────────────────┘  │
  └─────────────────────────────────────────────────────────────────────────┘
        │                               │
        │ Soroban SDK calls             │ SQL / RLS
        ▼                               ▼
  ┌──────────────────────────┐   ┌──────────────────────────────────────────┐
  │  Stellar Testnet          │   │              Supabase (Postgres)          │
  │                          │   │                                          │
  │  ┌─────────────────────┐ │   │  Tables:                                 │
  │  │   energy_token      │ │   │  • cooperatives  (id, name, admin_addr)  │
  │  │   (SEP-41 token)    │ │   │  • meters        (id, pubkey_hex, active)│
  │  │   1 token = 1 kWh   │ │   │  • readings      (id, kwh, anchored,     │
  │  └─────────────────────┘ │   │                   minted, tx hashes)     │
  │  ┌─────────────────────┐ │   │  • certificates  (id, kwh, retired,      │
  │  │   audit_registry    │ │   │                   anchor_tx, mint_tx,    │
  │  │   immutable anchors │ │   │                   erc1888_token_id)      │
  │  └─────────────────────┘ │   │  • cooperative_goals (id, cooperative_id,│
  │  ┌─────────────────────┐ │   │                   period, target_kwh)    │
  │  │community_governance │ │   │                                          │
  │  │proposals + voting   │ │   │  RLS: row-level security per cooperative │
  │  └─────────────────────┘ │   └──────────────────────────────────────────┘
  └──────────────────────────┘
        │
        │  Certificate created event
        ▼
  ┌─────────────────────────────────────────────────────────────────────────┐
  │              Energy Web Origin Bridge (Node.js + ethers.js)             │
  │                                                                         │
  │  1. Receive new certificate via Supabase realtime (id, kwh, anchor_tx)  │
  │  2. Issue ERC-1888 EAC token on Energy Web Chain                        │
  │     metadata: { solarproofCertId, solarproofAnchorTx, kwh }             │
  │  3. Store ERC-1888 token ID on certificate (erc1888_token_id)           │
  │  4. Best-effort: retry with backoff, never blocks certificate minting   │
  └─────────────────────────────────────────────────────────────────────────┘
        │
        │  ERC-1888 mint
        ▼
  ┌──────────────────────────┐
  │   Energy Web Chain        │
  │   ERC-1888 EAC registry   │
  └──────────────────────────┘
        ▲
        │  Verify chain of custody
        │
  ┌─────────────────────────────────────────────────────────────────────────┐
  │                       Public Verifier  /verify                          │
  │                                                                         │
  │  Input:  certificate ID or tx hash                                      │
  │  Output: meter reading → Ed25519 proof → ledger anchor → cert → retired │
  │  Also:   embed code generator for third-party sites                     │
  └─────────────────────────────────────────────────────────────────────────┘
        ▲
        │  iframe embed (no auth)
        │
  ┌─────────────────────────────────────────────────────────────────────────┐
  │              Embeddable Widget  /embed/certificate/[id]                 │
  │                                                                         │
  │  Shows: kWh, issued date, cooperative name, retired status, QR code     │
  │  Cache-friendly; sandbox iframe attributes enforced                     │
  └─────────────────────────────────────────────────────────────────────────┘

  ┌─────────────────────────────────────────────────────────────────────────┐
  │              Mobile App  (React Native, apps/mobile/)                   │
  │                                                                         │
  │  Screens: login, meter list, meter detail, reading history              │
  │  Shared business logic from @solarproof/stellar                         │
  │  Push notifications: failed readings, certificate issuance              │
  │  Offline support: cached meter list readable without connectivity       │
  └─────────────────────────────────────────────────────────────────────────┘
```

---

## Component Breakdown

### Frontend (`apps/web/src/app/`)

| Route | Component | Description |
|---|---|---|
| `/` | `page.tsx` | Landing page / product overview |
| `/dashboard` | `dashboard/page.tsx` | Operator metrics: kWh totals, certificate counts, charts, recent readings, production goal tracker |
| `/certificates` | `certificates/page.tsx` | Certificate history with date/meter filters and CSV export |
| `/verify` | `verify/page.tsx` | Public chain-of-custody verifier (no login required); includes embed code generator |
| `/embed/certificate/[id]` | `embed/certificate/[id]/page.tsx` | Iframe-embeddable certificate verification widget (no auth, cache-friendly) |

### API Routes (`apps/web/src/app/api/`)

| Endpoint | Method | Purpose |
|---|---|---|
| `/api/health` | GET | Liveness probe used by smoke tests and uptime monitoring |
| `/api/readings` | POST | Accept signed meter reading; verify Ed25519, anchor on Stellar, mint token |
| `/api/certificates` | GET | List certificates with filtering (date, meter) and CSV export |
| `/api/certificates/[id]/retire` | POST | Retire a certificate via the energy_token contract |
| `/api/verify` | GET | Resolve a certificate ID or tx hash to its full audit chain |
| `/api/goals` | GET/POST | Read and configure cooperative production goals (kWh per period) |

### Smart Contracts (`apps/contracts/`)

| Contract | Language | Purpose |
|---|---|---|
| `energy_token` | Rust / Soroban | SEP-41 token — 1 token = 1 kWh; supports mint and retire |
| `audit_registry` | Rust / Soroban | Immutable store of signed meter reading hashes |
| `community_governance` | Rust / Soroban | Cooperative proposals and on-chain voting |

### Shared Packages (`packages/stellar/`)

| Export | Purpose |
|---|---|
| `kwhToStroops(kwh)` | Unit conversion: kWh → Stellar stroops (contract amount) |

The `@solarproof/stellar` package is also consumed by the React Native mobile
app (`apps/mobile/`) so that unit conversion and Stellar-related business logic
stay in sync across web and mobile clients.

### Mobile App (`apps/mobile/`)

A React Native application for field meter operators, published to the App
Store and Google Play.

| Screen | Description |
|---|---|
| Login | Authenticates the operator against Supabase |
| Meter list | Lists meters for the operator's cooperative; cached for offline reading |
| Meter detail | Shows meter status and metadata |
| Reading history | Paginated reading history per meter |

- **Shared logic**: reuses business logic from `@solarproof/stellar`.
- **Push notifications**: delivered for failed readings and certificate issuance.
- **Offline support**: the meter list is cached locally and remains readable
  without connectivity.

### Production Goals (`cooperative_goals`)

Cooperatives can configure a kWh production target per period. The dashboard
renders a progress bar comparing actual vs target kWh and raises an alert when
production falls below 80% of the target pace. Goal data is stored in the
Supabase `cooperative_goals` table (see the Supabase tables above).

### Embeddable Certificate Widget (`/embed/certificate/[id]`)

A standalone, iframe-embeddable page that third-party sites (buyers, auditors)
can embed to display a "verified green energy" badge linking back to SolarProof.

- Displays: kWh, issued date, cooperative name, retired status, and a QR code.
- No authentication required; responses are cache-friendly.
- Sandbox iframe attributes are enforced.
- The `/verify` page provides an embed code generator that produces the iframe
  snippet for a given certificate.

### Internationalization

The web app supports multiple locales via message catalogs in `messages/`
(`en.json`, `fr.json`, `es.json`). Supported locales are declared in
`SUPPORTED_LOCALES`, and the language switcher exposes each option (e.g.
"Español" for Spanish). Date and number formatting uses the matching BCP-47
locale (e.g. `es-ES` for Spanish). The `i18n:check` CI job validates that every
locale catalog contains all translation keys.

### Infrastructure

| Component | Technology | Role |
|---|---|---|
| Hosting | Vercel | Next.js serverless deployment |
| Database | Supabase (Postgres) | Persistent store for readings, meters, certificates, cooperative goals |
| Blockchain | Stellar Testnet | On-chain anchoring and certificate tokens |
| Bridge | Energy Web Origin bridge (Node.js + ethers.js) | Issues ERC-1888 EAC tokens on Energy Web Chain for each new certificate |
| Mobile | React Native | Field operator app (App Store + Google Play) |
| Monorepo | Turborepo + pnpm | Build orchestration and workspace management |
| CI | GitHub Actions | Lint, type-check, build, i18n:check, Rust fmt/clippy/test |
| Monitoring | Sentry | Runtime error tracking (client + server + edge) |
| Analytics | Vercel Analytics + Speed Insights | Frontend performance and usage |

### Energy Web Origin Bridge (`apps/bridge/`)

A standalone Node.js microservice (ethers.js) that mirrors each new SolarProof
certificate as an ERC-1888 EAC token on Energy Web Chain. It subscribes to Supabase
realtime events on `certificates`, embeds the SolarProof Stellar anchor tx hash in
the token metadata, and writes the resulting ERC-1888 token ID back onto the
certificate record (`erc1888_token_id`). Issuance is best-effort: failures are
retried with backoff and recorded on the certificate, and never affect minting on
Stellar. A certificate is never issued twice.

See [ADR-008: Energy Web Origin Bridge](./adr/008-energy-web-origin-bridge.md)
and [IREC / Energy Web Interop](./IREC_ENERGYWEB_INTEROP.md) for details.

### Async Job Queue (`enqueue`, `anchor_and_mint` worker)

Anchoring and minting are executed asynchronously: API routes enqueue a job
(via `enqueue`) and the `anchor_and_mint` worker processes it in the background,
moving the job through its lifecycle states and retrying transient failures
(Stellar RPC timeouts, open circuit breakers) with backoff.

For the queue architecture, job lifecycle states, how to inspect stuck jobs in
the Supabase dashboard, common failure modes and their recovery steps, and how
to manually re-enqueue a failed job using `scripts/requeue-job.mjs`, see the
[Job Queue Runbook](./runbooks/job-queue.md).

---

## Data Flow — Meter Reading to Certificate

```
1. Meter generates Ed25519 keypair (scripts/gen-meter-key.mjs)
2. Meter signs: sign({ meter_id, kwh_in_stroops, timestamp })
3. POST /api/readings with { meter_id, kwh, timestamp, signature_hex }
4. API verifies signature against meter.pubkey_hex from Supabase
5. API computes reading hash = SHA-256(meter_id ‖ kwh_stroops ‖ timestamp)
6. API calls audit_registry.anchor(reading_hash) on Stellar → anchor_tx_hash
7. API calls energy_token.mint(recipient, kwh_stroops) → mint_tx_hash
8. API inserts certificate row in Supabase
9. Energy Web Origin bridge issues ERC-1888 EAC token on Energy Web Chain,
   embedding anchor_tx_hash in token metadata → erc1888_token_id
10. Bridge stores erc1888_token_id on the certificate row
11. Operator views certificate on /certificates (web) or mobile reading history
12. Auditor verifies full chain on /verify or via an embedded widget
```

---

## Security Boundaries

- **Meter → API**: Ed25519 signature verification; invalid signatures rejected with 401
- **API → Supabase**: Service role key used server-side only; never exposed to client
- **API → Stellar**: Minter secret key stored as server-side env var (`MINTER_SECRET_KEY`)
- **API → Bridge**: Zero-trust internal authentication — every outbound Next.js call to the bridge must include the `X-Internal-Secret` header; the bridge rejects requests without a valid secret even on internal routes, so network isolation is no longer the sole control. The secret is sourced from Secrets Manager (via env) and rotated through the same secrets rotation process as other credentials.
- **Bridge → Energy Web Chain**: Bridge signer key stored as server-side env var only; never exposed to client or logs
- **Client → Supabase**: Anon key with row-level security policies per cooperative
- **Public Verifier**: Read-only, no authentication required
- **Embed Widget**: No authentication required; sandbox iframe attributes enforced; cache-friendly responses contain only public certificate data
- **Mobile App**: Authenticates via Supabase; cached data stored locally on device for offline access

See [ADR-008: Energy Web Origin Bridge](./adr/008-energy-web-origin-bridge.md)
for the bridge's token metadata schema, retry/idempotency model, and security
considerations.

---

## Multi-Cooperative Support (Design)

Backlog item #608 / issue #919. This section is the design contract that must be
merged before any implementation work begins. It covers the database schema,
API contract changes, governance scoping, and UI flows required to support more
than one cooperative per deployment.

### Goals

- Strict row-level isolation between cooperatives for every tenant-owned table.
- Every API route derives `cooperative_id` from the authenticated session, never
  from client-supplied request parameters.
- Governance proposals belong to exactly one cooperative and are invisible to
  members of other cooperatives.
- Users who belong to more than one cooperative can switch the active
  cooperative from the UI.

### Database Schema

New and changed tables:

| Table | Change | Notes |
|---|---|---|
| `cooperatives` | unchanged | `id`, `name`, `admin_addr` |
| `cooperative_members` | **new** | `(cooperative_id, user_id, role, created_at)`; unique on `(cooperative_id, user_id)`; `role` in `owner`, `admin`, `operator`, `viewer` |
| `meters` | add `cooperative_id` | NOT NULL, FK → `cooperatives(id)`; indexed |
| `readings` | add `cooperative_id` | NOT NULL, FK → `cooperatives(id)`; indexed; denormalized from the meter for fast RLS filtering |
| `certificates` | add `cooperative_id` | NOT NULL, FK → `cooperatives(id)`; indexed |
| `cooperative_goals` | unchanged | already carries `cooperative_id` |
| `governance_proposals` | add `cooperative_id` | NOT NULL, FK → `cooperatives(id)`; indexed |
| `governance_votes` | add `cooperative_id` | NOT NULL, FK → `cooperatives(id)`; indexed; must match the parent proposal's cooperative |

Migration outline:

1. Create `cooperative_members` and backfill one `owner` row per existing
   cooperative from the current admin address.
2. Add nullable `cooperative_id` columns to `meters`, `readings`,
   `certificates`, `governance_proposals`, and `governance_votes`.
3. Backfill from the single existing cooperative, then set `NOT NULL` and add
   the foreign keys and indexes.
4. Enable RLS on every tenant-owned table.

### Row-Level Security

All tenant-owned tables use the same policy shape, keyed on the caller's
membership:

```sql
create policy "members read own cooperative"
  on certificates for select
  using (
    cooperative_id in (
      select cooperative_id from cooperative_members
      where user_id = auth.uid()
    )
  );
```

- `select`, `insert`, `update`, and `delete` policies are defined per table and
  each requires membership in the row's `cooperative_id`.
- Writes additionally require a role of `owner`, `admin`, or `operator` where
  appropriate (e.g. retiring a certificate requires `operator` or above).
- The service role used by server-side route handlers bypasses RLS; route
  handlers must therefore apply the same `cooperative_id` filter explicitly.
- `cooperatives` itself is readable only for cooperatives the caller is a member
  of.

### API Contract Changes

- The authenticated session carries the active `cooperative_id`. It is resolved
  server-side from `cooperative_members` and the user's selected cooperative
  (stored in the session cookie / JWT claim), never from a query parameter or
  request body.
- Every route handler that reads or writes tenant data filters by the session's
  `cooperative_id`:
  - `GET /api/certificates` — filter by `cooperative_id` in addition to date and
    meter filters.
  - `POST /api/readings` — resolve the meter, verify it belongs to the session's
    cooperative, and stamp `cooperative_id` on the reading and certificate.
  - `POST /api/certificates/[id]/retire` — reject with 404 if the certificate's
    `cooperative_id` does not match the session.
  - `GET /api/goals`, `POST /api/goals` — scoped to the session's cooperative.
  - `GET /api/verify` — remains public and unscoped; it resolves by certificate
    ID or tx hash and returns the cooperative name as public data.
- A request whose session has no active cooperative, or whose active cooperative
  the user is no longer a member of, returns `403`.
- New endpoint `GET /api/cooperatives` returns the cooperatives the caller
  belongs to (id, name, role) for the UI selector.
- New endpoint `POST /api/cooperatives/switch` sets the active cooperative in the
  session after verifying membership.

### Governance Scoping

- `governance_proposals` and `governance_votes` carry `cooperative_id`.
- Proposal listing, detail, creation, and voting endpoints filter by the
  session's `cooperative_id`; a proposal from another cooperative returns `404`.
- The `community_governance` Soroban contract stores `cooperative_id` alongside
  each proposal so on-chain votes are attributable to a single cooperative.
- Vote weight and eligibility are computed from `cooperative_members` for the
  proposal's cooperative only.

### UI Flows

- **Cooperative selector**: shown in the app header only when the signed-in user
  belongs to more than one cooperative. Selecting a cooperative calls
  `POST /api/cooperatives/switch` and refreshes server components so all data
  views reflect the new scope.
- **Single-cooperative users**: no selector is rendered; the active cooperative
  is implied by their sole membership.
- **Dashboard, certificates, goals, and governance pages**: all read data for
  the active cooperative and display its name in the page header.
- **Mobile app**: the meter list and reading history are scoped to the active
  cooperative; the cooperative selector is available from the account screen.
- **Empty state**: users with no cooperative membership see a message directing
  them to contact an administrator.
=======