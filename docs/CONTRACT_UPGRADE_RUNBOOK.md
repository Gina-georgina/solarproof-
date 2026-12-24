# Contract Upgrade Runbook

## Readiness status

**Not ready for production upgrades.** This runbook records the required
operational checks, but it does not provide an executable upgrade path.

The current contracts do not yet have a verified, shared upgrade flow:

- `community_governance` has `propose_upgrade`, `cancel_upgrade`, and
  `execute_upgrade` entry points with an on-chain ledger timelock. They require
  the configured admin's authorization.
- `multisig_admin` records proposals and approvals, but its generic operation
  path does not dispatch the stored call data to another contract. Reaching the
  approval threshold is therefore not sufficient to authorize a target
  contract upgrade.
- `energy_token` now exposes an admin-gated upgrade path (see
  [energy_token upgrade path](#energy_token-upgrade-path) below). It is a
  single-admin flow and is not yet wired to multisig approval.
- `audit_registry` does not currently expose an upgrade entry point.

Do not treat an approved multisig operation or a pending governance proposal as
proof that a target contract can be upgraded safely. The missing authorization
and dispatch path must be implemented, tested, and reviewed before this runbook
can be used for a production upgrade.

## Required implementation before use

1. Implement an admin-authorized upgrade flow for each upgradeable contract.
2. Connect multisig approval to the target contract through an authenticated
   contract invocation; do not decode or execute arbitrary call data without a
   strict operation schema.
3. Apply and test the configured time-lock before the wasm update can execute.
4. Test that an upgrade preserves existing storage, rejects unauthorized
   callers, rejects early execution, and handles cancellation or replacement
   safely.
5. Review the migration and rollback behavior for the specific new wasm before
   deploying it.

## energy_token upgrade path

`energy_token` implements the ADR-007 upgrade strategy with a two-step,
admin-gated replace flow and an on-chain timelock:

- `propose_upgrade(new_wasm_hash: BytesN<32>)` — callable only by the
  contract's `admin` address. Records the proposed wasm hash and the ledger
  timestamp at which it becomes executable. The delay is at least 24 hours
  (`UPGRADE_TIMELOCK_SECONDS`).
- `execute_upgrade()` — callable only by the `admin` address. Rejects the call
  with an error if no proposal is pending, if the timelock has not yet elapsed,
  or if the caller is not the admin. On success it replaces the contract wasm
  with the proposed hash and clears the pending proposal.
- `cancel_upgrade()` — callable only by the `admin` address. Clears a pending
  proposal so a superseded or withdrawn wasm hash cannot be installed later.

Unauthorized callers (any address other than the configured `admin`) receive an
authorization error from every entry point above.

### Procedure

1. Build the reviewed wasm, record its SHA-256 wasm hash, source revision,
   toolchain, and audit reference.
2. Verify the target network, contract ID, current wasm hash, and the `admin`
   address configured on the contract.
3. Call `propose_upgrade(new_wasm_hash)` from the `admin` address and record the
   transaction hash and the ledger timestamp of the proposal.
4. Wait at least 24 hours (the on-chain timelock). Do not attempt to bypass the
   delay; an early `execute_upgrade()` call fails with an error.
5. Call `execute_upgrade()` from the `admin` address and record the transaction
   hash and ledger sequence.
6. Verify the installed wasm hash and run read-only state checks plus the
   contract's post-upgrade smoke tests before resuming dependent operations.
7. If validation fails, propose and execute a rollback upgrade to the previous
   wasm hash using the same two-step flow (including the 24-hour timelock). A
   wasm rollback does not automatically undo storage migrations or external side
   effects.

If a proposal must be withdrawn before execution, call `cancel_upgrade()` from
the `admin` address and record the cancellation.

## Per-upgrade procedure

Once the implementation prerequisites above are complete (for `energy_token`,
use the dedicated procedure above):

1. Build the reviewed contract wasm and record its SHA-256 wasm hash, source
   revision, toolchain, and audit reference in the upgrade proposal.
2. Verify the target network, contract ID, current wasm hash, admin/controller
   configuration, and expected storage schema. Confirm that a tested rollback
   wasm is available.
3. Submit the upgrade proposal through the configured multisig/governance
   process. Verify the proposal hash and unlock ledger independently before
   collecting approvals.
4. Wait until the on-chain timelock has elapsed. Do not bypass the delay for an
   operational incident; use the documented incident process instead.
5. Execute the approved upgrade and record the transaction hash and ledger
   sequence.
6. Verify the installed wasm hash and run read-only state checks plus the
   contract's post-upgrade smoke tests before resuming dependent operations.
7. Monitor contract errors and application metrics. If validation fails, use
   the approved rollback upgrade; a wasm rollback does not automatically undo
   storage migrations or external side effects.

Keep the proposal, approvals, transaction hashes, pre/post-upgrade checks, and
any rollback details with the release record.

## ADR-007 alignment

ADR-007 specifies an admin-gated replace with a timelock between proposal and
execution. `energy_token` implements that approach directly on-chain via
`propose_upgrade` / `execute_upgrade` / `cancel_upgrade` with a minimum 24-hour
timelock. Multisig dispatch remains a separate follow-up; until it lands, the
`admin` address is the sole upgrade authority for `energy_token`.