# Integrity Mismatch Runbook

## Overview

The nightly anti-entropy job (`scripts/anti-entropy-check.ts`) compares every anchored reading's `reading_hash` in the database against the on-chain anchor stored in the `audit_registry` contract. A mismatch means the database and the chain disagree about what was anchored — this is a **critical** integrity alert and must be treated as a potential compromise until proven otherwise.

The job writes its results to the `integrity_checks` table and raises a Sentry **critical** alert on any mismatch.

---

## 1. Verify the alert details

1. Open the Sentry issue titled `Integrity mismatch: reading_hash vs on-chain anchor`.
2. Note the following from the event payload:
   - `reading_id` (or list of IDs) that failed verification
   - `db_hash` — the `reading_hash` currently stored in the database
   - `onchain_hash` — the hash returned by `audit_registry.is_anchored(hash)` / anchor lookup
   - `checked_at` — timestamp of the check run
   - `chain_id` / contract address used
3. Confirm the alert is not a duplicate of an already-triaged incident (search Sentry and the incident channel for the same `reading_id`).
4. Check whether the alert is a **single** reading or a **batch** (many readings failing at once usually indicates a bad deploy, a chain reorg, or a misconfigured RPC endpoint rather than targeted tampering).

> **Do not** modify any database rows or chain state until you have completed steps 2 and 3.

---

## 2. Re-run the check manually

Re-run the anti-entropy check against the affected readings to rule out a transient RPC failure or stale cache:

```bash
# Full check (same as the nightly job)
pnpm tsx scripts/anti-entropy-check.ts

# Targeted check for specific reading IDs
pnpm tsx scripts/anti-entropy-check.ts --reading-ids <id1>,<id2>
```

Inspect the latest rows in `integrity_checks`:

```sql
SELECT id, checked_at, reading_id, db_hash, onchain_hash, status
FROM integrity_checks
WHERE status = 'mismatch'
ORDER BY checked_at DESC
LIMIT 50;
```

- If the re-run reports **match**, the original alert was likely transient (RPC timeout, load-balanced node lag). Record this in the incident notes and monitor the next nightly run.
- If the re-run reports **mismatch** again, proceed to step 3.

---

## 3. Compare DB `reading_hash` against the on-chain anchor

Independently verify both sides of the comparison so you are not relying solely on the job's output.

**Database side:**

```sql
SELECT id, reading_hash, anchored_at, updated_at
FROM readings
WHERE id = '<reading_id>';
```

**Chain side:** query the `audit_registry` contract directly (via the project's RPC provider or a block explorer):

```bash
# Example using cast (Foundry)
cast call <AUDIT_REGISTRY_ADDRESS> \
  "is_anchored(bytes32)(bool)" <db_hash> \
  --rpc-url "$RPC_URL"
```

Also fetch the anchor record for the reading's expected hash (from the `anchored_at` timestamp / anchor event logs) to obtain the `onchain_hash` that was originally written.

Record both values in the incident notes:

| Source | Hash |
| --- | --- |
| DB `readings.reading_hash` | `0x...` |
| On-chain anchor | `0x...` |

---

## 4. Determine whether DB or chain is authoritative

The on-chain anchor is the **source of truth** for anchored readings — the chain is append-only and cannot be silently rewritten by a database compromise. However, confirm the following before concluding the DB was tampered with:

1. **Was there a legitimate re-anchor?** Check whether a newer anchor event exists for this reading (e.g. a correction flow that re-anchored an updated hash). If so, the DB may be correct and the job may be comparing against a stale anchor — file a bug against the job.
2. **Was there a chain reorg?** Check block confirmations and reorg depth around `anchored_at`. If the anchor transaction was reorged out, the reading is effectively unanchored; re-anchor it rather than treating it as tampering.
3. **Was the RPC endpoint wrong?** Confirm `chain_id` and contract address in the job config match production.
4. **Was there a recent migration or backfill?** Check deploy history for any script that rewrote `reading_hash`.

If none of the above explain the discrepancy, assume the **database was modified without a corresponding on-chain update** and treat it as a security incident.

---

## 5. Containment

If tampering is suspected:

1. **Freeze writes** to the affected tables to prevent further modification and preserve evidence:
   - Put the API into read-only mode (set `WRITES_ENABLED=false` in the deployment config and roll the service), or
   - Revoke `INSERT`/`UPDATE`/`DELETE` on `readings` for the application role:
     ```sql
     REVOKE INSERT, UPDATE, DELETE ON readings FROM app_service_role;
     ```
2. **Rotate the service role key** (and any other credentials with write access to `readings`) immediately:
   - Generate a new key in the secrets manager.
   - Update the deployment secret and restart services.
   - Revoke the old key.
3. **Preserve evidence**: take a snapshot / logical dump of `readings` and `integrity_checks` before any remediation, and export the relevant chain logs.
4. **Restrict access**: limit database access to the incident responders until the root cause is known.

---

## 6. Notification

1. Post in the incident channel with: alert time, affected reading IDs, DB vs on-chain hashes, containment actions taken, and current status.
2. Page the on-call security lead if not already engaged.
3. If customer data or anchored records are confirmed tampered with, follow the security incident disclosure process and notify the compliance owner.

---

## 7. Recovery and audit

1. **Restore the authoritative hash**: once containment is in place and the root cause is understood, restore `readings.reading_hash` to the on-chain anchored value (or, if the DB value is confirmed legitimate and was never anchored, anchor the correct hash on-chain through the normal anchoring flow).
2. **Re-run the anti-entropy check** and confirm `integrity_checks` reports `match` for all affected readings.
3. **Unfreeze writes** and restore the application role's permissions once verification passes.
4. **Audit trail**: ensure the incident, root cause, actions taken, and verification results are recorded in the incident tracker and linked from the Sentry issue.
5. **Post-incident review**: identify how the unauthorized modification occurred (access path, credential leak, missing control) and add preventive measures (e.g. stricter DB permissions, alerting on direct writes to `readings`, more frequent anti-entropy runs).
6. **Close the Sentry issue** only after the re-run passes and the post-incident review is scheduled.