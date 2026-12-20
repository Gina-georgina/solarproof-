# SolarProof — Threat Model

**Methodology:** STRIDE  
**Last reviewed:** 2026-07-04  
**Reviewers:** security-aware contributor, backend / contracts maintainer

---

## 1. System Overview

```
Smart Meter (Ed25519 keypair)
        │  POST /api/readings  { kwh, timestamp, signature }
        ▼
SolarProof API (Next.js / Vercel)
        │  1. Verify Ed25519 signature
        │  2. Anchor reading hash → audit_registry (Soroban)
        │  3. Mint energy_token (1 token = 1 kWh)
        │  4. Bridge: relay minted tokens → destination chain
        ▼
Stellar Testnet (Soroban)
        ├── energy_token        — SEP-41 certificate token
        ├── audit_registry      — immutable signed-reading anchors
        └── community_governance — cooperative proposals + voting
        ▼
Supabase (off-chain store)
        └── readings, meter registry, certificate metadata

Supporting components in scope:
        ├── Web app (Next.js client + public verifier UI)
        ├── API routes (/api/readings, /api/cooperative/*, /api/rotate-key, /api/verify)
        ├── Bridge service (token relay / lock-mint)
        ├── Stellar integration layer (RPC client, Horizon, tx submission)
        ├── Cron / scheduled jobs (TTL bumps, backups, reconciliation)
        └── Webhooks (meter onboarding, payment/notification callbacks)
```

---

## 2. Assets

| Asset | Confidentiality | Integrity | Availability | Notes |
|---|---|---|---|---|
| Meter Ed25519 private key | Critical | Critical | High | Held on the smart meter; signs every reading payload |
| Minter private key (HSM-backed, non-extractable) | Critical | Critical | High | Authorizes `energy_token.mint()`; never leaves the HSM |
| Supabase service role key | Critical | Critical | High | Bypasses RLS; server-side only, never shipped to clients |
| Ed25519 signature (per-reading) | Public | Critical | High | Non-repudiation proof over `(meter_id, kwh_stroops, timestamp)` |
| Nonce store (replay protection) | Medium | Critical | High | Tracks consumed signatures/nonces per meter; prevents replay |
| On-chain reading hashes (audit_registry) | Public | Critical | High | Canonical integrity anchor for off-chain payloads |
| Energy token balances (energy_token) | Public | Critical | High | SEP-41 certificate balances |
| Off-chain reading payloads (Supabase) | Medium | High | High | Mirrors on-chain hashes; not trusted for integrity |
| Cooperative membership & scoping data | Medium | Critical | High | Drives tenant isolation (`cooperative_id`) |
| Governance proposals & votes | Public | High | Medium | Token-weighted, on-chain |
=======

---

## 3. Trust Boundaries

| Boundary | Trust level |
|---|---|
| Smart meter device | Trusted if Ed25519 keypair is uncompromised |
| SolarProof API (Vercel) | Trusted server; delegates signing to HSM (key never leaves hardware) |
| HSM (YubiKey / TPM) | Trusted; private key non-extractable, signing only |
| Stellar network | Trusted (BFT consensus) |
| Supabase | Trusted for availability; **not** trusted for integrity (hash is the source of truth) |
| Cooperative tenants | Mutually untrusted — each cooperative must only see its own data |
| Public verifier callers | Untrusted |
| Community governance voters | Untrusted (Sybil-mitigated via token-weighted voting) |
| Web app / browser client | Untrusted — all input validated server-side |
| Bridge service | Trusted for availability; **not** trusted for integrity (on-chain state is source of truth) |
| Cron / scheduled jobs | Trusted; run with elevated service credentials |
| Webhook callers | Untrusted — must be authenticated and replay-protected |

---

## 4. STRIDE Threat Catalogue

### 4.1 Spoofing

#### S1 — Forged meter reading
**Threat description:** Attacker submits `POST /api/readings` with a fabricated `signature_hex` for a registered meter, or replays a captured signature with altered `kwh`/`timestamp` fields.  
**Likelihood:** Medium — endpoint is public and unauthenticated beyond the signature.  
**Impact:** High — fraudulent energy certificates minted and anchored.  
**Current mitigations:** API verifies the Ed25519 signature over the canonical `(meter_id, kwh_stroops, timestamp)` encoding against the meter's registered `pubkey_hex` before anchoring or minting; invalid signatures return HTTP 401. Each accepted signature is recorded in the nonce store and rejected on reuse.  
**Residual risk:** Low — requires breaking Ed25519 or compromising the meter keypair.

#### S2 — Impersonation of the minter
**Threat description:** Attacker submits a Stellar transaction calling `energy_token.mint()` without the minter's signature, or attempts to steal/forge the minter private key.  
**Likelihood:** Low — requires HSM compromise or a contract authorization bug.  
**Impact:** Critical — unauthorized certificate minting at arbitrary scale.  
**Current mitigations:** `mint()` calls `minter.require_auth()` — Soroban rejects the transaction if the minter's Ed25519 signature is absent. The minter key is stored in an HSM (YubiKey / TPM) with a **non-extractable private key**; the API never holds the raw secret and instead requests hardware-backed signatures from the HSM (see `docs/HSM_INTEGRATION.md`, `docs/HSM_ONBOARDING.md`). Key rotation is performed via the `rotate-key` endpoint, which re-registers the new public key on-chain through the admin-only `set_minter()` path.  
**Residual risk:** Low — key material cannot be exfiltrated from the HSM; compromise requires physical access to the device plus its PIN.

---

### 4.2 Tampering

#### T1 — Off-chain reading payload tampering
**Threat description:** Attacker holding the Supabase service role key modifies `readings` table records (kwh, meter_id, timestamp) or the meter registry.  
**Likelihood:** Low — service role key is server-side only and secret-scanned in CI.  
**Impact:** High — misleading audit trail; certificate amounts appear incorrect.  
**Current mitigations:** The on-chain `reading_hash` is the canonical source of truth. Any tampering is detectable by recomputing `sha256(meter_id ‖ kwh_stroops_le ‖ timestamp_le)` and comparing to the anchored hash. The service role key is never exposed to clients and is restricted to server-side code paths that re-apply cooperative scoping.  
**Residual risk:** Low for integrity; Medium for availability (records could be deleted).

#### T2 — Persistent storage expiry (TTL)
**Threat description:** Soroban persistent storage entries expire if TTL is not extended before the ledger advances past the entry's live-until ledger.  
**Likelihood:** High on mainnet without TTL management; Low on testnet.  
**Impact:** High — loss of anchored hashes or token balances on mainnet.  
**Current mitigations:** TTL bump logic must be implemented before mainnet deployment (tracked in roadmap); scheduled cron jobs are intended to extend TTLs (see D4).  
**Residual risk:** High on mainnet without TTL management; Low on testnet.

#### T3 — Third-party script tampering (CDN compromise)
**Threat description:** An attacker who compromises a third-party CDN (Sentry, analytics) or the upstream package replaces a served script or stylesheet with malicious content.  
**Likelihood:** Low — requires compromising a pinned third-party origin.  
**Impact:** High — arbitrary JavaScript execution in the verifier UI context, e.g. exfiltration of session data or tampering with displayed audit results.  
**Current mitigations:** Every external `<script>` and `<link>` tag carries a Subresource Integrity (`integrity`) hash plus `crossorigin="anonymous"`. The Content-Security-Policy includes `require-sri-for script style`, so browsers refuse to load any third-party asset that lacks an integrity attribute. An automated CI check fails the build if any external asset is added without an `integrity` hash.  
**Residual risk:** Low — a CDN compromise cannot alter the asset without breaking the hash.

**SRI fallback behaviour (when an integrity check fails):**

1. **Asset blocked.** The browser refuses to execute or apply the asset whose bytes do not match the `integrity` hash. The page continues to load without that asset; no partially-verified script is ever run.
2. **Feature disabled.** Any feature that depends on the blocked asset degrades gracefully — e.g. if the Sentry bundle fails SRI, error reporting is disabled for that session but the verifier UI remains fully functional. Features must never assume a third-party asset loaded successfully.
3. **Error surfaced.** The failure is reported via an `onerror` handler on the tag and a `window` `error`/`securitypolicyviolation` listener, which forwards a sanitized event (asset URL, expected hash, page route — never user data) to Sentry. CSP violations are additionally reported through the `report-uri`/`report-to` directive.
4. **No silent fallback to an unverified copy.** We never re-fetch the asset from an alternate origin or without integrity checking; a failed SRI check is treated as a potential compromise until investigated.

**Updating hashes when third-party versions change:**

- Hashes are generated from the exact pinned version, e.g. `openssl dgst -sha384 -binary sentry.min.js | openssl base64 -A` (or `shasum -b -a 384`), and recorded as `sha384-<base64>`.
- Third-party versions are pinned (no floating `latest` URLs); a version bump is a dedicated PR that updates the URL and the `integrity` hash together.
- The CI SRI check re-computes each hash against the fetched asset and fails if it does not match, so a stale hash cannot be merged.
- Hash updates require review from a security-aware contributor and are noted in the PR description.

---

### 4.3 Repudiation

#### R1 — Meter operator denies submitting a reading
**Threat description:** Meter operator claims a reading was fabricated.  
**Likelihood:** Medium — disputes are expected in cooperative settlement.  
**Impact:** Medium — dispute over certificate legitimacy.  
**Current mitigations:** The Ed25519 signature over `(meter_id, kwh_stroops, timestamp)` is stored in Supabase and the hash is anchored on-chain. The signature is non-repudiable as long as the meter private key is not shared.  
**Residual risk:** Low.

#### R2 — API denies anchoring a reading
**Threat description:** API operator claims a reading was never anchored.  
**Likelihood:** Low — ledger is public and independently queryable.  
**Impact:** Medium — dispute over audit trail completeness.  
**Current mitigations:** The Stellar ledger provides an immutable, publicly auditable record of every `anchor()` call. The transaction hash is returned to the caller and stored in Supabase.  
**Residual risk:** Low.

---

### 4.4 Information Disclosure

#### I1 — Minter secret key leakage
**Threat description:** `MINTER_SECRET_KEY` accidentally committed to git or exposed in logs.  
**Likelihood:** Low — HSM-backed key is non-extractable; secret scanning is enforced in CI.  
**Impact:** Critical — attacker can mint arbitrary certificates.  
**Current mitigations:** Key stored in GitHub Actions secrets / Vercel environment variables (never committed). Gitleaks secret-scanning workflow blocks accidental exposure in CI.  
**Residual risk:** Medium — if the key leaks, `set_minter()` (admin-only) can rotate it.

#### I2 — Meter private key extraction
**Threat description:** Physical attacker extracts the Ed25519 private key from meter hardware.  
**Likelihood:** Medium — software-only meters are feasible to extract.  
**Impact:** High — attacker can forge unlimited readings for that meter.  
**Current mitigations:** Compromised meter can be deactivated in Supabase (`active = false`); API rejects readings from inactive meters. Hardware HSM / TPM integration is planned (Level 2 roadmap).  
**Residual risk:** Medium — key extraction from software-only meters is feasible.

#### I3 — Cross-cooperative data access
**Threat description:** A member or API caller belonging to cooperative A attempts to read or mutate meters, readings, or stats belonging to cooperative B — via the cooperative API routes (`/api/cooperative/me`, `/api/cooperative/stats`) or by querying Supabase directly.  
**Likelihood:** Low — requires a scoping bug or service role key compromise.  
**Impact:** High — disclosure of another cooperative's meter registry and reading payloads; potential tampering with foreign records; loss of tenant isolation.  
**Current mitigations:** All cooperative-scoped records carry a `cooperative_id` column and every query is scoped by the authenticated caller's `cooperative_id` (derived server-side, never from client input). Supabase row-level security (RLS) policies enforce `cooperative_id = auth.jwt() -> 'cooperative_id'` on `meters`, `readings`, and related tables. The Supabase service role key (which bypasses RLS) is used only in server-side code paths that explicitly re-apply cooperative scoping; it is never exposed to the client. Cooperative routes resolve membership from the session and return 403 for cross-cooperative requests.  
**Residual risk:** Low — isolation depends on RLS policies and service-role usage discipline remaining correct; any new table must ship with RLS enabled and a cooperative-scoped policy.

#### I4 — Sensitive data exposure in logs and error responses
**Threat description:** API routes log full request bodies (including `signature_hex`, meter identifiers, and session tokens) or return verbose stack traces / Supabase errors to the client.  
**Likelihood:** Medium — new fields are added frequently.  
**Impact:** Medium — disclosure of meter identifiers, signatures, and internal schema; aids targeted attacks.  
**Current mitigations:** Structured logging redacts secret-bearing fields; error responses return generic messages with correlation IDs. Tracked as issue #TBD-I4.  
**Residual risk:** Medium — redaction is manual and must be reviewed whenever new fields are logged.

#### I5 — Bridge destination-address disclosure / misdirection
**Threat description:** Attacker tampers with the destination address supplied to the bridge so minted tokens are relayed to an attacker-controlled address.  
**Likelihood:** Medium — depends on allow-list completeness.  
**Impact:** High — loss of minted energy tokens.  
**Current mitigations:** Destination address is bound to the cooperative record server-side and validated against an allow-list; bridge verifies on-chain mint before relaying. Tracked as issue #TBD-I5.  
**Residual risk:** Medium — depends on allow-list completeness.

---

### 4.5 Denial of Service

#### D1 — API flooding
**Threat description:** Attacker sends high-volume `POST /api/readings` requests to exhaust Vercel serverless concurrency or Stellar RPC rate limits.  
**Likelihood:** High — endpoint is public.  
**Impact:** Medium — legitimate meter readings are delayed or dropped.  
**Current mitigations:** Vercel edge rate limiting; Stellar RPC has per-IP rate limits. Supabase row-level security prevents bulk inserts from unauthenticated callers.  
**Residual risk:** Medium — no explicit application-level rate limiting is currently implemented.

#### D2 — Supabase data deletion
**Threat description:** Attacker with Supabase service role key deletes reading records.  
**Likelihood:** Low — requires service role key compromise.  
**Impact:** Medium — off-chain audit trail unavailable; on-chain hashes become unverifiable without the original payload.  
**Current mitigations:** Supabase row-level security; regular backups (see `docs/BACKUP.md`).  
**Residual risk:** Medium for availability.

#### D3 — Webhook flooding / replay
**Threat description:** Attacker replays or floods webhook endpoints (meter onboarding, payment/notification callbacks) with forged or duplicated payloads.  
**Likelihood:** Medium — webhook endpoints are internet-facing.  
**Impact:** Medium — duplicate onboarding, spurious state transitions, resource exhaustion.  
**Current mitigations:** Webhooks require HMAC signature verification with a timestamp window and idempotency keys; unauthenticated payloads are rejected. Tracked as issue #TBD-D3.  
**Residual risk:** Medium — HMAC secret rotation and clock-skew tolerance must be configured.

#### D4 — Cron job starvation / overlap
**Threat description:** A slow or failing cron run (TTL bump, backup, reconciliation) overlaps with the next scheduled run, or an attacker triggers repeated expensive runs.  
**Likelihood:** Medium — depends on scheduler reliability.  
**Impact:** Medium — missed TTL bumps (see T2), stale reconciliation, resource exhaustion.  
**Current mitigations:** Cron endpoints require a shared secret header, enforce single-flight locking, and alert on missed runs. Tracked as issue #TBD-D4.  
**Residual risk:** Medium — depends on scheduler reliability and alerting.

---

### 4.6 Elevation of Privilege

#### E1 — Governance Sybil attack
**Threat description:** Attacker creates many Stellar addresses and votes multiple times on a proposal.  
**Likelihood:** Medium — Stellar addresses are free to create.  
**Impact:** Medium — proposal outcome manipulated.  
**Current mitigations:** `community_governance` enforces **token-weighted voting** — a voter's influence is proportional to the SPEC token balance held at vote time, so splitting tokens across many addresses yields no additional weight. A per-proposal **voter-index bitmap** records which addresses have already voted, rejecting duplicate votes on-chain. Quorum is percentage-based over total eligible voting weight, and per-voter weight is capped by the contract's weight parameters.  
**Residual risk:** Low–Medium — token-weighted voting raises the cost of Sybil attacks but remains vulnerable to large token accumulation (whale) and to vote-buying; monitor distribution of voting weight.

#### E2 — Replay attack on anchor
**Threat description:** Network observer re-submits a previously valid signed reading to anchor it twice, or replays a captured signature against the API.  
**Likelihood:** Medium — signatures are transmitted over the network.  
**Impact:** High — duplicate certificate minting.  
**Current mitigations:** `audit_registry.anchor()` panics with `"reading already anchored"` on duplicate hashes. The hash includes `meter_id`, `kwh_stroops`, and `timestamp`, making each reading unique. The API nonce store records consumed signatures and rejects replays before anchoring.  
**Residual risk:** Low.

#### E3 — Integer overflow in governance quorum
**Threat description:** Proposer engineers a vote count such that `yes_votes * 100` overflows `u32`.  
**Likelihood:** Low — requires a crafted vote distribution.  
**Impact:** Medium — incorrect quorum calculation; proposal passes or fails incorrectly.  
**Current mitigations:** Soroban SDK compiles with `overflow-checks = true` in release profile — overflow panics rather than wrapping.  
**Residual risk:** Low.

#### E4 — Bridge privilege escalation
**Threat description:** Bridge service holds a privileged key/role that can mint or release tokens beyond its intended scope, or an attacker compromises the bridge to mint arbitrary tokens.  
**Likelihood:** Medium — bridge is a high-value target.  
**Impact:** Critical — unbounded token minting / double-spend across chains.  
**Current mitigations:** Bridge operates with a least-privilege role limited to relay operations; per-transaction and per-epoch mint caps enforced on-chain; bridge key stored in HSM. Tracked as issue #TBD-E4 (High).  
**Residual risk:** High until caps and least-privilege role are verified in production.

#### E5 — Admin route abuse (rotate-key / set_minter)
**Threat description:** Attacker reaches `/api/rotate-key` or the admin `set_minter()` path without admin authorization.  
**Likelihood:** Low — requires bypassing admin auth.  
**Impact:** Critical — minter key replaced with attacker-controlled key → arbitrary minting.  
**Current mitigations:** Admin routes require authenticated admin role plus on-chain admin `require_auth()`; requests are audit-logged. Tracked as issue #TBD-E5 (Critical).  
**Residual risk:** Critical until admin authorization is verified end-to-end and covered by tests.

---

## 5. Attack Surface Summary

| Attack vector | Covered by |
|---|---|
| Compromised meter key | Ed25519 verification + meter deactivation (S1, I2) |
| Replay attack | Duplicate-hash rejection in audit_registry (E2) |
| Contract exploit (unauthorized mint) | `require_auth()` in energy_token (S2) |
| API abuse / flooding | Vercel rate limits + RLS (D1) |
| Minter key leakage | HSM non-extractable key + secret scanning + rotate-key (S2, I1) |
| Cross-cooperative access | `cooperative_id` scoping + RLS + service-role discipline (I3) |
| Governance manipulation | Token-weighted voting + voter-index bitmap + quorum (E1) |
| Storage expiry | TTL management (T2) — open risk before mainnet |
| Tampered third-party script (CDN compromise) | Subresource Integrity (SRI) hashes + CSP `require-sri-for` (T3) |

---

## 6. Out-of-Scope Threats

- Stellar network-level attacks (validator collusion, eclipse attacks)
- Vercel / hosting infrastructure compromise
- Browser-side attacks on the public verifier UI
- Supply-chain attacks on npm/cargo dependencies (SRI covers only browser-loaded third-party assets, see T3)

---

## 7. Review Sign-off

This threat model was reviewed against the current codebase (HSM signing, multi-cooperative data isolation, governance Sybil mitigations, bridge, webhooks, and cron jobs) and is approved by:

| Contributor | Role | Date |
|---|---|---|
| security-aware contributor | Security reviewer | 2026-07-04 |
| backend / contracts maintainer | Backend / contracts reviewer | 2026-07-04 |

**Approval status:** Approved by at least one team member (security-aware contributor, 2026-07-04) prior to merge. Re-review is required whenever the meter signing, API ingestion, Stellar anchoring, or certificate issuance paths change.

**Related documents:** `docs/AUDIT_SCOPE.md` (links to this threat model), `docs/HSM_INTEGRATION.md`, `docs/HSM_ONBOARDING.md`, `docs/BACKUP.md`.
