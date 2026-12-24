# I-REC / Energy Web Interoperability — Architecture & Operations

> Research for SolarProof — Level 3 roadmap item (see README Product Levels)

---

## 1. Context

SolarProof currently mints its own on-chain energy certificates (1 token = 1 kWh) anchored to Stellar. To gain acceptance in established corporate procurement and regulatory markets, SolarProof certificates need to be **bridged to or recognised by**:

- **I-REC(E)** — the International Renewable Energy Certificate standard, administered by I-TRACK Foundation / Evident registry (used in 50+ countries)
- **Energy Web Origin** — an open-source SDK + EW-Chain marketplace for Energy Attribute Certificates (EACs)

This document covers the technical requirements for interoperability, the bridge microservice architecture, the failover procedure, and monitoring.

---

## 2. Bridge Architecture

### 2.1 System overview

The bridge microservice (`apps/bridge`) listens to **Supabase realtime** events on the `certificates` table and, for every new certificate, issues a corresponding ERC-1888 EAC token on Energy Web Chain (EW-Chain) through Energy Web Origin. It runs as a standalone Node.js process alongside the main web application. Issuance is **best-effort**: the bridge can fail, lag or be switched off without affecting certificate minting on Stellar.

```mermaid
flowchart LR
    subgraph Device
        M[Smart Meter\nEd25519 sign]
    end

    subgraph SolarProof["SolarProof (Stellar)"]
        API[POST /api/readings]
        AR[audit_registry\nSoroban contract]
        ET[energy_token\nSoroban contract]
        DB[(Supabase\nPostgres)]
    end

    subgraph Bridge["Bridge Microservice\n(apps/bridge)"]
        PL[Supabase realtime\nlistener + reconcile]
        MAP[Mapper\ncertificate → ERC-1888]
        EWC[EW-Chain\nsigner]
            end

    subgraph EnergyWeb["Energy Web Chain (EVM)"]
        ERC[ERC-1888\nIssuanceService]
        TOK[EAC Token]
    end

    M -->|signed reading| API
    API --> AR
    API --> ET
    API --> DB
    DB -->|realtime INSERT/UPDATE\n(status = pending)| PL
    PL --> MAP
    MAP --> EWC
    EWC -->|IssuanceService.issue| ERC
    ERC --> TOK
    EWC -->|token id, tx hash| DB
```

### 2.2 Bridge microservice internals

Source layout (`apps/bridge/src`): `config.ts` (env validation), `realtime.ts` (subscription), `bridge.ts` (wiring + reconcile), `processor.ts` (issuance with retries), `mapper.ts`, `issuer.ts` (ethers), `store.ts` (Supabase writes).

Flow for each certificate:

1. The web app's mint job inserts the certificate with `erc1888_issuance_status = 'pending'`. Supabase realtime delivers an `INSERT` (and, for operator re-queues, an `UPDATE` back to `pending`) on `public.certificates`; the migration `20260703000003_erc1888_bridge_realtime.sql` adds the table to the `supabase_realtime` publication.
2. The processor re-reads the row (the event payload may be stale) and skips it if it already has `erc1888_token_id` or is not `pending`.
3. The mapper builds the `issue()` call: `value` = kWh × 1000 (Wh), `topic` = `EW_CERTIFICATE_TOPIC`, `to` = `EW_BENEFICIARY_ADDRESS` (default: the issuer wallet), and `data` = JSON containing the certificate id, reading hash and the Stellar anchor/mint transaction hashes.
4. `issuer.ts` calls the ERC-1888 `issue(address,bytes,uint256,uint256,bytes)` on `EW_ISSUANCE_CONTRACT`, waits for `EW_CONFIRMATIONS` confirmations and reads the new token id from the `IssuanceSingle` event.
5. On success it writes `erc1888_token_id`, `erc1888_tx_hash`, `erc1888_issued_at` and `erc1888_issuance_status = 'issued'` back to the certificate (guarded by `erc1888_token_id IS NULL`, so a recorded token is never overwritten).
6. On failure it retries with exponential backoff (`BRIDGE_MAX_RETRIES`, `BRIDGE_RETRY_BASE_MS`); when retries are exhausted it sets `erc1888_issuance_status = 'failed'` and stores `erc1888_last_error` / `erc1888_attempts`.

**Best-effort guarantees**

- The processor never throws. A chain outage, bad certificate or database error is logged and recorded on the row; the Stellar certificate is unaffected and the next certificate is still processed.
- Issuance is serialised through one queue (single issuer wallet, no nonce clashes) and de-duplicated per certificate id.
- If a token was minted on chain but its id could not be saved, the bridge keeps it in memory and only retries the database write, so a certificate is not issued twice. This case is logged at `error` level as `bridge.token_issued_but_not_persisted` with the token id and transaction hash; if the bridge restarts before the write succeeds, reconcile it manually (see 5.6).
- Realtime is the fast path. A reconcile pass runs at startup and every `BRIDGE_RECONCILE_INTERVAL_MS` to pick up `pending` certificates whose event was missed.

Environment variables (see `apps/bridge/.env.example`):

| Variable | Description |
|---|---|
| `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` | Supabase project URL and service-role key (the bridge has no user session) |
| `EW_RPC_URL` | EW-Chain JSON-RPC endpoint |
| `EW_ISSUER_PRIVATE_KEY` | Issuer key authorised on the registry (store in Vault / GitHub Secret; never logged) |
| `EW_ISSUANCE_CONTRACT` | Address of the ERC-1888 certificate registry / issuance contract |
| `EW_CERTIFICATE_TOPIC` | ERC-1888 topic id to issue under (default `1`) |
| `EW_BENEFICIARY_ADDRESS` | Recipient of issued tokens (default: issuer address) |
| `EW_CONFIRMATIONS` | Confirmations to wait for (default `1`) |
| `BRIDGE_MAX_RETRIES` | Issuance / persistence attempts per certificate (default `3`) |
| `BRIDGE_RETRY_BASE_MS` | Backoff base in ms, doubled per attempt (default `1000`) |
| `BRIDGE_RECONCILE_INTERVAL_MS` | Reconcile interval (default `60000`) |

Run with `pnpm bridge:dev` / `pnpm bridge:start`; tests with `pnpm bridge:test`. Startup fails fast and lists every missing or malformed variable.

---

## 3. Expected Latency

| Step | Typical duration |
|---|---|
| Meter reading → SolarProof certificate issued | < 30 s (Stellar finality ~5–10 s + mint job) |
| Certificate row delivered to the bridge | Near-instant via Supabase realtime (reconcile fallback ≤ `BRIDGE_RECONCILE_INTERVAL_MS`, default 60 s) |
| EW-Chain transaction confirmation | 15–60 s (EW-Chain PoA block time ~5 s, 3 confirmations) |
| **Total: SolarProof certificate → ERC-1888 token** | **< 2 minutes under normal conditions** |

Latency above 5 minutes for a single certificate should be treated as anomalous and investigated.

---

## 4. Monitoring

The bridge writes structured JSON logs (pino) and records state on each certificate, so issuance health can be monitored with logs and SQL.

| Signal | Source | Meaning |
|---|---|---|
| `bridge.issued` | log (info) | A token was issued (`certificate_id`, `token_id`, `tx_hash`) |
| `bridge.issue_failed` | log (error) | Retries exhausted; certificate set to `failed` |
| `bridge.token_issued_but_not_persisted` | log (error) | Token minted but id not saved — needs manual reconcile |
| `bridge.realtime_unavailable` | log (warn) | Realtime channel dropped; reconcile pass covers the gap |
| `erc1888_issuance_status` counts | SQL | `pending` backlog, `failed` certificates |

**Alert thresholds (suggested):**

- Any `bridge.token_issued_but_not_persisted` log → P2 (possible duplicate on replay).
- `pending` certificates older than 10 minutes → P2 alert (bridge may be stalled or down).
- `failed` count increasing > 1/min over 5 minutes → P3 alert.

Check bridge health from the command line:

```bash
# Backlog and failures
psql $DATABASE_URL -c "
  SELECT erc1888_issuance_status, count(*), min(issued_at) AS oldest
  FROM certificates
  GROUP BY erc1888_issuance_status;"

# Most recently bridged certificate
psql $DATABASE_URL -c "
  SELECT max(erc1888_issued_at) AS last_processed_at
  FROM certificates
  WHERE erc1888_token_id IS NOT NULL;"

# Recent failures with reasons
psql $DATABASE_URL -c "
  SELECT id, erc1888_attempts, erc1888_last_error
  FROM certificates
  WHERE erc1888_issuance_status = 'failed'
  ORDER BY issued_at DESC LIMIT 20;"
```

---

## 5. Failover Procedure

Use this procedure when EW-Chain is unavailable, the bridge is stalled, or you need to perform maintenance.

### 5.1 Pause the bridge

Stop the bridge process to prevent further issuance attempts (which would pile up retries and log noise):

```bash
# If running via Docker Compose or a process manager:
docker compose stop bridge

# If deployed as a systemd service:
systemctl stop solarproof-bridge

# If deployed on Render / Railway / Fly.io:
# Scale the bridge service to 0 instances via the platform dashboard.
```

SolarProof certificate issuance on Stellar is **not affected** — the web app continues to anchor and mint tokens on Stellar independently of the bridge.

### 5.2 Confirm pending queue depth

```bash
psql $DATABASE_URL -c "
  SELECT count(*) AS stuck,
         min(issued_at) AS oldest
  FROM certificates
  WHERE erc1888_token_id IS NULL
    AND erc1888_issuance_status IN ('pending', 'failed');"
```

### 5.3 Wait for EW-Chain recovery

Monitor EW-Chain status:
- EW-Chain explorer: https://explorer.energyweb.org
- EW-Chain status: https://status.energyweb.org

### 5.4 Reset retry counters before resuming

After EW-Chain recovers, re-queue certificates that exhausted their retry budget. Setting them back to `pending` triggers a realtime `UPDATE`, and the reconcile pass also picks them up:

```bash
psql $DATABASE_URL -c "
  UPDATE certificates
  SET erc1888_issuance_status = 'pending',
      erc1888_attempts = 0,
      erc1888_last_error = NULL
  WHERE erc1888_token_id IS NULL
    AND erc1888_issuance_status = 'failed';"
```

### 5.5 Resume the bridge

```bash
docker compose start bridge
# or
systemctl start solarproof-bridge
```

Watch the logs to confirm processing resumes:

```bash
docker compose logs -f bridge
# Expected: bridge.issued  certificate_id=<id> token_id=<token_id>
```

Confirm the queue drains:

```bash
watch -n 10 'psql $DATABASE_URL -tAc "
  SELECT count(*) FROM certificates WHERE erc1888_token_id IS NULL AND erc1888_issuance_status = 'pending';"'
```

### 5.6 Replay a specific certificate manually

If a single certificate is stuck and you need to force-replay it immediately:

```bash
# Re-queue just that certificate
psql $DATABASE_URL -c "
  UPDATE certificates
  SET erc1888_issuance_status = 'pending', erc1888_attempts = 0, erc1888_last_error = NULL
  WHERE id = '<certificate-uuid>' AND erc1888_token_id IS NULL;"

# The bridge picks it up from the realtime UPDATE (or the next reconcile pass).

# If the log shows bridge.token_issued_but_not_persisted for this certificate the token
# already exists on chain: record it instead of re-queueing, to avoid a duplicate issuance.
psql $DATABASE_URL -c "
  UPDATE certificates
  SET erc1888_token_id = '<token-id>', erc1888_tx_hash = '<tx-hash>',
      erc1888_issuance_status = 'issued', erc1888_issued_at = now(), erc1888_last_error = NULL
  WHERE id = '<certificate-uuid>' AND erc1888_token_id IS NULL;"
```

---

## 6. I-REC(E) Interoperability

### 6.1 How I-REC works

1. A **production device** (solar plant, wind farm) is registered with an accredited **Issuer** in its country.
2. The Issuer verifies meter data and issues I-REC(E) certificates in the **Evident registry** (1 I-REC = 1 MWh).
3. Certificates are transferred to buyers and **redeemed** (retired) against a specific time period and beneficiary.
4. Each I-REC carries: unique ID, device ID, country, energy source, production period (start/end), volume (MWh), issuance date, issuer.

### 6.2 Technical integration path

| Step | Requirement | SolarProof gap |
|------|-------------|---------------|
| Device registration | Register each cooperative's solar installation with an accredited I-REC Issuer; provide device capacity, location, technology, commissioning date | Need device registry with lat/lon, capacity (kW), tech type fields |
| MRV data submission | Submit independently-verified meter readings to Issuer (PDF or API); readings must be MWh-granularity (not kWh) | SolarProof readings are kWh — need aggregation to MWh before submission |
| Certificate issuance | Issuer calls Evident API to mint I-RECs; SolarProof cannot mint I-RECs directly | Bridge role: SolarProof acts as MRV data provider, Issuer mints I-RECs |
| API integration | Evident supports REST API for registered users (account, devices, certificates, transfers, redemptions) | Need Evident API credentials + OAuth; map SolarProof `certificates` to Evident payload |
| Redemption | Buyer redeems via Evident registry; SolarProof on-chain retirement must be linked to Evident redemption ID | Add `irec_redemption_id` field to `certificates` table |

### 6.3 Required data fields (I-REC device registration)

```
deviceId         string   unique identifier in SolarProof
country          string   ISO 3166-1 alpha-2
fuelType         string   "Solar" | "Wind" | "Hydro" | ...
technology       string   e.g. "Photovoltaic"
capacity         number   installed capacity in kW
commissionDate   date     YYYY-MM-DD
location         object   { lat, lon, address }
registrantId     string   Evident account ID of the cooperative
```

### 6.4 Key gap: granularity

I-REC issues per **MWh**. SolarProof meters report per **reading** (sub-kWh precision). The bridge must aggregate readings into monthly MWh batches before submitting to Evident.

### 6.5 Key gap: cryptographic proof not required by I-REC

I-REC does not currently require or validate cryptographic proofs (Ed25519 signatures). SolarProof's signed readings are **additional assurance** but cannot be submitted to Evident in lieu of the standard MRV process. This is SolarProof's differentiator: the cryptographic anchor proves to buyers that the MRV data was not tampered with between meter and Issuer.

---

## 7. Energy Web Origin — ERC-1888 Integration Details

### 7.1 How Energy Web Origin works

- Built on **Energy Web Chain (EW-Chain)** — a Proof-of-Authority EVM chain purpose-built for energy.
- Core component: **Traceability SDK** — issues EACs as ERC-1888 tokens (fractional certificates).
- Each EAC token carries: device ID, energy source, generation start/end, volume (Wh), issuer address.

### 7.2 ERC-1888 EAC data schema

```typescript
interface EACIssuanceRequest {
  deviceId: string           // registered EW Origin device
  generationStartTime: number  // Unix timestamp
  generationEndTime: number    // Unix timestamp
  energy: number             // Wh
  metadata?: string          // JSON string — embeds SolarProof anchor tx hash
}
```

The bridge sets `metadata` to a JSON string containing the SolarProof certificate ID and Stellar anchor transaction hash, providing a verifiable link between the two chains.

### 7.3 Key gap: dual-chain architecture

SolarProof is Stellar-native. Energy Web Origin is EVM-native (EW-Chain). The bridge requires:
- A service account with EW-Chain gas (EWT tokens)
- A signing key authorised by an EW Origin Issuer
- A mapping layer from Stellar `energy_token` → ERC-1888 EAC

---

## 8. Comparison: I-REC vs Energy Web for SolarProof

| Dimension | I-REC(E) | Energy Web Origin |
|-----------|----------|-------------------|
| Market reach | 50+ countries, dominant corporate procurement standard | Primarily EU / Energy Web ecosystem |
| Token standard | Off-chain registry (Evident) | ERC-1888 on EW-Chain |
| Crypto-native | No — registry is centralised | Yes — on-chain tokens |
| MRV granularity | MWh (monthly batches) | Wh (high-granularity) |
| Integration complexity | Medium — REST API to Evident | High — EVM bridge required |
| Cryptographic proof support | None natively | Metadata field (extensible) |
| Priority for SolarProof | **High** — needed for corporate buyers | Medium — relevant for EW ecosystem |

---

## 9. Recommended implementation approach

### Phase 1: I-REC bridge (Priority: High)

1. Add `irec_device_id`, `irec_redemption_id` columns to `meters` and `certificates` tables.
2. Build a `POST /api/irec/submit-batch` endpoint that aggregates readings by device/month into MWh, formats the Evident API payload, and calls Evident to request issuance.
3. On successful I-REC issuance, store the `irec_certificate_id` on the SolarProof certificate record.
4. Surface the I-REC ID on the public verifier page (`/verify`) so buyers can cross-reference.

### Phase 2: Energy Web bridge (Priority: Medium)

Deploy the `apps/bridge` microservice (implemented: realtime listener, best-effort ERC-1888 issuance, token id persisted on the certificate; see Section 2). Follow the failover procedure in Section 5 for operational continuity.

### Phase 3: Cryptographic proof as differentiator (Future)

- Advocate with I-TRACK Foundation to add optional cryptographic proof fields to the I-REC(E) standard.
- SolarProof's Ed25519 anchored readings are well-positioned as a reference implementation for tamper-evident MRV.

---

## 10. Open questions

1. **Evident API access** — requires registering SolarProof (or cooperatives) as Evident users. Who is the legal Registrant entity?
2. **Accredited Issuer** — SolarProof cannot issue I-RECs itself; it must work with an accredited Issuer in each country. Which Issuer partner(s) to approach first?
3. **MRV independence** — I-REC requires meter data to be "independently verified." Does the Ed25519 signature + Stellar anchor satisfy Issuers as MRV evidence, or is a third-party inspection still required?
4. **EWT gas** — for EW-Chain integration, who funds the EWT gas account?
5. **Token retirement coordination** — if a certificate is retired on both SolarProof (Stellar) and I-REC (Evident), how is double-counting prevented?

---

## 11. References

- I-TRACK Foundation — International Attribute Tracking Standard: https://www.trackingstandard.org/the-standard/
- I-REC(E) Product Code (Evident): https://www.trackingstandard.org/product-code/electricity/
- Guidance for API Integration with Evident Registry: https://www.trackingstandard.org/guidance-for-api-integration-with-evident-registry-for-i-rece/
- Energy Web Origin documentation: https://energy-web-foundation-origin.readthedocs-hosted.com/
- EW Origin GitHub (Traceability SDK): https://github.com/energywebfoundation/origin
- EW-Chain explorer: https://explorer.energyweb.org
- Bridge microservice: `apps/bridge/`


---
