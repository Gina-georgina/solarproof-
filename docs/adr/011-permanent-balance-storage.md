# ADR-011: Permanent Ledger Storage for energy_token Balances

**Status:** Accepted
**Date:** 2026-12-24
**Issue:** #832

---

## Context

`energy_token` originally stored per-address balances in Soroban **persistent**
storage under the key `(symbol_short!("balance"), Address)`. Persistent entries
carry a TTL (ledger-sequence lifetime) that must be periodically extended —
either by contract-level `extend_ttl` calls or by the off-chain daily
`ttl-extend` cron job (`apps/web/src/app/api/jobs/ttl-extend/route.ts`,
runbook `docs/runbooks/ttl-extend.md`).

For a certificate token this is the wrong durability class:

- A holder's balance **is** the certificate. If the TTL extension job fails
  for longer than the extension window (~30 days), a balance entry can be
  garbage-collected and the holder irrecoverably loses kWh certificates that
  were backed by cryptographically anchored meter readings.
- Balances are long-tail state: most holders transact rarely, so natural
  contract activity cannot be relied on to keep entries alive.
- The failure mode is silent: balances would read as `0` after expiry rather
  than raising an operator-visible error.

Soroban offers three storage durability classes:

| Class | TTL behaviour | Typical use |
|---|---|---|
| Instance | Extended with the contract instance on invocation | Small always-needed config |
| Persistent | Independent TTL; expires unless extended | Revocable per-key state |
| **Permanent** | **No TTL — never expires, cannot be bumped** | **Immutable-value state such as token balances** |

## Decision

1. **Migrate balance storage to permanent entries.** All balance reads/writes
   (`balance`, `mint`, `mint_batch`, `transfer`, `transfer_from`, `burn`,
   `burn_from`, `retire`) now use `env.storage().permanent()` for the
   `(symbol_short!("balance"), Address)` key family. Balances can no longer
   expire, and no rent-extension is required or possible for them.
2. **Keep allowances and the retired-address flag persistent.** These are
   revocable operator state, not holder-owned value:
   - `DataKey::Allowance(from, spender)` — a holder can re-approve at any
     time; expiry of an unused allowance is an acceptable, well-understood
     SEP-41 deviation already documented in
     `docs/SEP41_COMPLIANCE_MATRIX.md`.
   - `DataKey::Retired(address)` — write-once compliance flag that is touched
     by the retirement flow itself; it remains covered by instance-adjacent
     activity and the daily sweep.
3. **Update the TTL-extension cron exclusion.** The daily `ttl-extend` job now
   documents an explicit exclusion list (`TTL_EXTENSION_EXCLUSIONS`) in
   `apps/web/src/app/api/jobs/ttl-extend/route.ts`:
   `energy_token_balances` is excluded because permanent entries have no TTL
   and must never be bumped. The sweep continues to extend the two contract
   **instances** (both still Persistent-durability ledger entries).
4. **Regression coverage.** `energy_token` unit/integration tests assert that a
   minted balance is present in permanent storage (and absent from persistent
   storage under the same key) and that the balance remains readable and
   transferable after the ledger advances far beyond the 30-day extension
   window used by the cron job.

## Alternatives considered

| Option | Outcome |
|---|---|
| Keep balances persistent and extend the cron to enumerate every balance key | Rejected — requires an off-chain index of all holder keys; the failure mode (silent balance loss) remains, only with a longer fuse |
| Keep balances persistent and add in-contract `extend_balance_ttl(account)` | Rejected — moves the operational burden onto holders/operators per key; still expirable by inactivity |
| Store balances in the instance blob | Rejected — instance storage is size-capped and shared; per-holder maps would bloat every invocation's rent footprint |
| Permanent storage for allowances too | Rejected — allowances are revocable operator grants, and SEP-41 already documents the expiry deviation |

## Consequences

- Holder balances are durable for the lifetime of the ledger — matching the
  product guarantee that a certificate is a permanent claim.
- Permanent entries cannot have their TTL bumped; tooling that attempts
  `extend-footprint-ttl` against them is a no-op and is excluded by design.
- Storage write costs for a new balance entry remain a single ledger entry;
  only the durability class changed, so the storage-size budgets in
  `docs/contracts/STORAGE_COST_ESTIMATION.md` continue to apply.
- The daily `ttl-extend` runbook no longer needs to account for balance
  entries; it still covers contract instances, audit_registry buckets,
  governance bitmaps, and energy_token allowances/retired flags.

## References

- Soroban storage durability classes:
  https://developers.stellar.org/docs/build/smart-contracts/storage
- Issue #832
- `docs/runbooks/ttl-extend.md`
- `docs/adr/008-storage-key-namespace-strategy.md` (key inventory updated)
