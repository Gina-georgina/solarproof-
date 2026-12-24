# Security Incident Response Playbook

This playbook covers response to a suspected or confirmed security incident affecting SolarProof's systems: Soroban smart contracts and keys, the Next.js API, Supabase, Redis, Stellar RPC, the internal bridge service, and scheduled cron jobs.

---

## 0. System Overview

| Component | Role | Key assets / secrets | Primary owner |
|-----------|------|----------------------|---------------|
| Soroban contracts (`energy_token`, `audit_registry`, etc.) | On-chain minting and audit anchoring | Admin key, minter key | Contracts team |
| Next.js API (Vercel) | Public readings API, mint/anchor orchestration, admin endpoints | `MINTER_SECRET_KEY`, `DEPLOYER_SECRET_KEY`, `BRIDGE_SHARED_SECRET`, Supabase service key, Redis URL | Platform team |
| Supabase (Postgres + Auth) | Readings, certificates, cooperative records | Service-role key, RLS policies | Platform team |
| Redis | Rate limiting, nonce/idempotency cache, bridge replay state | Redis credentials, cache contents | Platform team |
| Stellar RPC / Horizon | Chain reads, transaction submission, monitoring | Read-only access; RPC provider credentials | Contracts team |
| Bridge service (EW-Chain) | Internal service mediating anchoring/minting between API and chain | `BRIDGE_SHARED_SECRET`, bridge signing key | Bridge team |
| Cron jobs (Vercel Cron / GitHub Actions) | Scheduled anchoring, reconciliation, monitoring | Workflow tokens, deploy secrets | Platform team |

---

## 1. Severity Levels

| Level | Condition | Response Time |
|-------|-----------|--------------|
| P0 | Minter key leaked / unauthorized minting in progress | Immediate (< 1 hour) |
| P1 | Contract upgrade key compromised or suspicious admin call | < 4 hours |
| P2 | Suspected unauthorized anchor write or governance manipulation | < 24 hours |
| P3 | Anomaly detected, impact unclear | < 48 hours |

Incident types (see sections 8–11) map to these levels; when in doubt, start at the higher severity and downgrade after triage.

---

## 2. Detection Sources

- Stellar Explorer / Horizon transaction alerts on contract addresses
- Supabase log anomalies (unexpected `minted=true` without a valid reading, bulk reads/exports, RLS bypass attempts)
- Redis alerts (unexpected `KEYS`/`SCAN`/`FLUSHALL`, auth failures, memory/connection spikes, access from unknown hosts)
- Bridge service alerts (401/403 spikes, signature/timestamp failures, duplicate nonces, secret fingerprint mismatch)
- Cron job alerts (missed runs, repeated failures, unexpected manual triggers)
- Automated monitoring on `NEXT_PUBLIC_ENERGY_TOKEN_ID` / `NEXT_PUBLIC_AUDIT_REGISTRY_ID`
- GitHub Actions deploy log review and secret-scanning alerts
- Community or external reporter via [GitHub Security Advisory](../../security/advisories/new)

---

## 3. Immediate Containment (P0 / P1)

### 3.1 Freeze new deployments

1. Disable the **Deploy Contracts** GitHub Actions workflow:
   - Go to **Actions → Deploy Contracts → ⋯ → Disable workflow**
2. Revoke `DEPLOYER_SECRET_KEY` in GitHub secrets immediately.

### 3.2 Rotate the minter key

```bash
# Generate a replacement minter keypair
stellar keys generate minter-replacement --network mainnet

# Update the on-chain admin via the energy_token contract
stellar contract invoke \
  --id $NEXT_PUBLIC_ENERGY_TOKEN_ID \
  --source <ADMIN_SECRET> \
  --network mainnet \
  -- set_minter --minter <NEW_MINTER_ADDRESS>
```

3. Update `MINTER_SECRET_KEY` in Vercel environment variables and redeploy.

### 3.3 Pause minting in the API

Set the environment variable `MINT_PAUSED=true` in Vercel and redeploy. The readings API checks this flag and returns `503` for mint requests without rejecting anchoring.

---

## 4. Investigation

1. **Export transaction history** for all three contract addresses from the Stellar Horizon API:
   ```bash
   curl "https://horizon.stellar.org/accounts/<CONTRACT_ID>/transactions?limit=200&order=desc"
   ```
2. Identify the first suspicious transaction (unexpected `invoke_contract`, large mint, or unauthorized `set_admin`).
3. Cross-reference with `readings` and `certificates` tables in Supabase to find corresponding records.
4. Capture the full chain: ledger sequence → operation → source account → signing key.

---

## 5. Communication

| Audience | Channel | Timing |
|----------|---------|--------|
| Internal team | Private Slack / Signal | Within 30 min of P0 confirmation |
| Affected cooperatives | Direct email via admin_address on record | Within 2 hours |
| Public disclosure | GitHub Security Advisory (limited details until patched) | After fix is deployed |
| Stellar community | [Stellar Developer Discord](https://discord.gg/stellar) | If Stellar-network-level issue suspected |

Do **not** post key material, exploit details, or transaction IDs in public channels before the fix is deployed.

---

## 6. Recovery

1. **Deploy patched contracts** using the mainnet-gated workflow (requires approver sign-off — see `deploy-contracts.yml`).
2. **Re-initialize contracts** with new admin/minter addresses if keys were rotated.
3. **Audit minted certificates**: query `certificates` table for all records created during the incident window and mark suspect ones `retired=true` with a note.
4. **Re-enable** the deploy workflow and `MINT_PAUSED` flag after verification.

---

## 7. Post-Incident Review

Complete within 5 business days of resolution:

- [ ] Root cause identified and documented
- [ ] Timeline of events written up
- [ ] Affected records in Supabase audited and corrected
- [ ] Monitoring/alerting improved to detect same class of issue earlier
- [ ] `SECURITY.md` updated if scope changes
- [ ] CVE filed if applicable

---

## 8. Internal-Service Authentication Threats

The zero-trust boundary between the Next.js API and the internal bridge service is enforced by a shared secret (`BRIDGE_SHARED_SECRET`) plus a request signature. The following threats are in scope for this playbook.

### 8.1 Threat summary

| Threat | Description | Severity |
|--------|-------------|----------|
| Shared-secret leakage | `BRIDGE_SHARED_SECRET` exposed via logs, CI output, or a compromised environment | P0 |
| Replay attack | A captured, validly signed bridge request is re-submitted to trigger duplicate anchoring/minting | P1 |
| Rotation gap | Secret rotated on one side only, or old secret left valid, allowing continued use of a leaked value | P1 |
| Signature downgrade | Requests accepted without a signature or with a weak/absent timestamp check | P1 |

### 8.2 Detection

- Alert on bridge requests whose signature timestamp is outside the accepted skew window (default ±5 min).
- Alert on duplicate `(request_id, nonce)` pairs or repeated idempotency keys within the replay window.
- Alert on bridge 401/403 spikes, or on successful bridge calls originating from unexpected source IPs/regions.
- Monitor for `BRIDGE_SHARED_SECRET` appearing in application logs, error traces, or GitHub Actions output (secret-scanning + log grep).
- Alert when the bridge and API report different secret versions/fingerprints during the handshake.

### 8.3 Immediate response

1. **Rotate the shared secret** on both sides in a single coordinated change:
   - Generate a new high-entropy value (≥32 bytes) and store it in Vercel and the bridge's secret store.
   - Deploy the bridge first (accepting old + new during a short overlap), then the API, then retire the old secret.
2. **Invalidate replay state**: flush the nonce/idempotency cache for the affected window so replayed requests cannot be silently accepted.
3. **Block the source**: if a specific caller is implicated, deny it at the bridge ingress and review its recent requests.
4. **Assess impact**: query `certificates` and `readings` for records created via bridge calls during the exposure window and mark suspect records `retired=true` with a note.

### 8.4 Recovery and hardening

- Confirm both services report the same secret fingerprint before re-enabling traffic.
- Enforce timestamp + nonce validation and reject unsigned requests at the bridge.
- Add automated rotation with a documented schedule and a canary check that fails closed if the two sides disagree.
- Ensure the secret is never logged; redact it in error handlers and CI output.

---

## 9. Stellar Key Compromise

Covers compromise of any Stellar signing key: minter key, admin/upgrade key, deployer key, or bridge signing key.

### 9.1 Detection

- Unauthorized `set_minter`, `set_admin`, or contract upgrade operations on chain.
- Mints or anchor writes not correlated with a `readings` record or bridge request.
- Secret-scanning alerts or key material appearing in logs, CI output, or a public repository.
- Signer activity from an unexpected source account or at an unexpected time.

### 9.2 Containment

1. Set `MINT_PAUSED=true` in Vercel and redeploy (stops mint requests; anchoring continues).
2. Disable the **Deploy Contracts** workflow and revoke `DEPLOYER_SECRET_KEY` in GitHub secrets.
3. Rotate the compromised key on chain (see §3.2 for the minter key; use the equivalent admin call for other roles).
4. Update the corresponding secret in Vercel / the bridge secret store and redeploy.
5. If the admin key is compromised, treat the contract as untrusted until ownership is recovered; coordinate with Stellar ecosystem contacts if funds or third-party integrations are at risk.

### 9.3 Investigation

- Export transaction history for all contract addresses from Horizon (§4) and identify the first unauthorized operation.
- Cross-reference `readings` and `certificates` in Supabase for the incident window.
- Determine how the key leaked (env var exposure, CI log, developer machine, phishing) and preserve evidence.

### 9.4 Recovery

- Re-initialize contracts with new admin/minter addresses if ownership changed.
- Audit and retire (`retired=true`) certificates minted during the window.
- Rotate any other secrets that shared the same exposure path.
- Re-enable the deploy workflow and clear `MINT_PAUSED` after verification.

---

## 10. Redis Data Leak

Covers unauthorized access to, or exfiltration of, Redis data (rate-limit keys, nonce/idempotency state, cached session or request data) or exposure of Redis credentials.

### 10.1 Detection

- Redis auth failures, connections from unknown IPs, or `KEYS`/`SCAN`/`FLUSHALL`/`CONFIG` commands in logs.
- Unexpected memory drop, replication changes, or snapshot/export activity.
- Redis URL or password appearing in logs, CI output, or a public repository.
- Sudden loss of nonce/idempotency state (possible flush) or replay alerts on the bridge.

### 10.2 Containment

1. Rotate the Redis password/credentials and update Vercel and the bridge secret store; redeploy both.
2. Restrict network access to the Redis instance (allowlist API and bridge egress only) and disable public exposure.
3. If replay state may have been tampered with, flush the affected nonce/idempotency keys and treat in-flight bridge requests as untrusted (§8.3).
4. If cached data included personal or cooperative information, treat as a data incident and follow §5 communication timing.

### 10.3 Investigation

- Review Redis slowlog, connection logs, and provider audit logs for the exposure window.
- Identify which key namespaces were read or modified and whether any contained PII or secrets.
- Confirm whether the leak enabled downstream actions (e.g. replaying bridge requests).

### 10.4 Recovery

- Confirm Redis is reachable only from expected sources and auth is enforced.
- Rebuild any lost rate-limit/nonce state; verify bridge replay protection is active.
- Assess notification obligations if personal data was exposed; document in the post-incident review.

---

## 11. Bridge EW-Chain Incident

Covers incidents specific to the bridge service beyond shared-secret threats in §8: bridge outage or desync with the EW-Chain, stuck or duplicated anchoring/minting, or a compromised bridge host.

### 11.1 Detection

- Bridge health check failures, queue backlog growth, or anchoring lag beyond threshold.
- Duplicate mints/anchors for the same reading, or readings stuck in `pending` past the SLA.
- Bridge host showing unexpected processes, outbound connections, or credential access.
- Mismatch between bridge-reported and on-chain state during reconciliation cron runs.

### 11.2 Containment

1. Set `MINT_PAUSED=true` and pause the bridge queue (drain mode) to stop new submissions.
2. If the bridge host is suspected compromised: isolate it, rotate `BRIDGE_SHARED_SECRET` and the bridge signing key (§8.3, §9.2), and block its egress.
3. Disable cron jobs that trigger bridge submissions until state is reconciled.
4. Preserve bridge logs and queue state before any restart.

### 11.3 Investigation

- Reconcile bridge queue records against `readings`, `certificates`, and on-chain transactions for the incident window.
- Identify whether duplicates, gaps, or unauthorized submissions occurred and their source.
- Check EW-Chain side status and any partner notifications received.

### 11.4 Recovery

- Replay only verified, idempotent queue entries; mark duplicates `retired=true` with a note.
- Restart the bridge with rotated credentials and confirm secret fingerprint agreement with the API.
- Re-enable cron jobs and clear `MINT_PAUSED` after reconciliation passes.

---

## 12. Contacts

Contact list verified during the tabletop exercise on 2026-07-18. Re-verify at each review.

| Role | Contact |
|------|---------|
| On-call engineer | GitHub `@solarproof/oncall` team (paging via team notification settings) |
| Security lead | security-lead@solarproof.example (placeholder — confirm before use) |
| Platform / infrastructure | platform@solarproof.example (placeholder — confirm before use) |
| Contracts team | contracts@solarproof.example (placeholder — confirm before use) |
| Security reporter | GitHub Security Advisories (private) |
| Stellar incident | security@stellar.org |
| Supabase support | Supabase dashboard support (project owner account) |
| Vercel support | Vercel dashboard support (team owner account) |
| Redis provider support | Provider dashboard support (account owner) |
| EW-Chain partner contact | Recorded in the internal contact registry (not in this repo) |

> Note: email addresses marked "placeholder" must be replaced with verified addresses in the internal contact registry; do not commit personal phone numbers to this repository.

---

## 13. Tabletop Exercise Record

| Field | Value |
|-------|-------|
| Date | 2026-07-18 |
| Duration | 90 minutes |
| Participants | 3 (Security lead, Platform engineer, Contracts engineer) |
| Facilitator | Security lead |
| Scenarios | (1) Minter key leak with unauthorized minting; (2) Redis credential exposure and replay-state tampering; (3) Bridge EW-Chain duplicate anchoring after host compromise |
| Findings | Detection alerts for Redis anomalous commands were not configured — added to §2 and §10.1; bridge drain mode procedure was undocumented — added to §11.2; contact list contained stale addresses — refreshed in §12; cron job pause procedure was unclear — clarified in §11.2 |
| Follow-up actions | Configure Redis command alerts; add bridge drain-mode runbook link; verify placeholder emails in internal registry; schedule next exercise with ≥3 participants |

---

*Last updated: 2026-07-18*
*Next review due: 2027-01-18 (6 months)*
