# Account Key Rotation Runbook

This runbook covers rotation of privileged keys for the `audit_registry` and `energy_token` smart contracts, including verification, replay-protection notes, and rollback/emergency procedures.

> **Audience:** Contract admins, on-call engineers, and release managers.
> **Scope:** `audit_registry` and `energy_token` privileged keys (admin, signer, and any role-based keys defined in `docs/CONTRACT_ACCOUNT_ROTATION.md`).

---

## 1. Overview

Privileged keys authorize state-changing operations such as anchoring audit records and minting/burning energy tokens. Rotation replaces an active key `K1` with a new key `K2` while preserving contract state and ensuring that `K1` can no longer authorize operations after rotation.

**Key rotation is a two-phase operation:**

1. **Register** the new key `K2` (still inactive).
2. **Activate** `K2` and **revoke** `K1` atomically (or in a tightly controlled sequence).

After activation, any transaction signed with `K1` must be rejected with `ContractError::UnauthorisedSigner`. This is the replay-protection guarantee verified by `account_rotation_integration_test.rs`.

---

## 2. Prerequisites

Before starting a rotation:

- [ ] You have access to the current privileged key `K1` (or a signer authorized to rotate).
- [ ] You have generated and securely stored the new key `K2` (see §3).
- [ ] You have the contract IDs for `audit_registry` and `energy_token` in the target environment.
- [ ] You have confirmed the target network (testnet/mainnet) and have a rollback plan (§7).
- [ ] You have notified stakeholders and scheduled a maintenance window if required.
- [ ] CI is green on the commit containing the rotation tooling and tests.

### Environment variables

Export the following before running any command. Never commit these values.

```bash
export NETWORK="testnet"                      # or "mainnet"
export AUDIT_REGISTRY_ID="<contract-id>"
export ENERGY_TOKEN_ID="<contract-id>"
export ADMIN_SECRET="<path-to-K1-secret>"     # current privileged key
export NEW_ADMIN_SECRET="<path-to-K2-secret>" # new privileged key
export RPC_URL="<rpc-endpoint>"
```

---

## 3. Generate the new key `K2`

Generate `K2` in a secure environment (HSM, air-gapped machine, or secrets manager). Do **not** reuse `K1` or any previously rotated key.

```bash
# Example: generate a new Stellar keypair (adjust to your key management tooling)
stellar keys generate --global rotation-k2 --network "$NETWORK"
```

Store the secret in your secrets manager and record only the **public key** in the rotation ticket.

> **Replay-protection note:** Never re-register a previously revoked key. The contract tracks revoked keys and will reject re-activation. If you suspect `K1` was compromised, treat the rotation as an emergency (§8).

---

## 4. Rotate `audit_registry`

### 4.1 Inspect current state

```bash
stellar contract invoke \
  --id "$AUDIT_REGISTRY_ID" \
  --network "$NETWORK" \
  --source "$ADMIN_SECRET" \
  -- get_admin
```

Confirm the returned address matches the public key of `K1`.

### 4.2 Register `K2`

```bash
stellar contract invoke \
  --id "$AUDIT_REGISTRY_ID" \
  --network "$NETWORK" \
  --source "$ADMIN_SECRET" \
  -- register_signer \
  --signer "$(stellar keys address rotation-k2)"
```

### 4.3 Activate `K2` and revoke `K1`

```bash
stellar contract invoke \
  --id "$AUDIT_REGISTRY_ID" \
  --network "$NETWORK" \
  --source "$ADMIN_SECRET" \
  -- rotate_admin \
  --new_admin "$(stellar keys address rotation-k2)"
```

This call atomically sets `K2` as the active admin and marks `K1` as revoked.

### 4.4 Verify rotation

```bash
# Active admin must be K2
stellar contract invoke \
  --id "$AUDIT_REGISTRY_ID" \
  --network "$NETWORK" \
  --source "$NEW_ADMIN_SECRET" \
  -- get_admin

# K1 must be reported as revoked
stellar contract invoke \
  --id "$AUDIT_REGISTRY_ID" \
  --network "$NETWORK" \
  --source "$NEW_ADMIN_SECRET" \
  -- is_revoked \
  --signer "$(stellar keys address rotation-k1)"
```

Expected: `get_admin` returns `K2`'s public key; `is_revoked` returns `true` for `K1`.

### 4.5 Replay check (mandatory)

Attempt a privileged operation signed with `K1` and confirm it fails with `ContractError::UnauthorisedSigner`:

```bash
stellar contract invoke \
  --id "$AUDIT_REGISTRY_ID" \
  --network "$NETWORK" \
  --source "$ADMIN_SECRET" \
  -- anchor \
  --payload "replay-probe"
```

Expected: the invocation fails with `UnauthorisedSigner`. **Do not proceed to §5 until this check passes.** If `K1` is still accepted, halt and follow §8.

---

## 5. Rotate `energy_token`

Repeat the same sequence for `energy_token`:

```bash
# 5.1 Inspect
stellar contract invoke --id "$ENERGY_TOKEN_ID" --network "$NETWORK" \
  --source "$ADMIN_SECRET" -- get_admin

# 5.2 Register K2
stellar contract invoke --id "$ENERGY_TOKEN_ID" --network "$NETWORK" \
  --source "$ADMIN_SECRET" -- register_signer \
  --signer "$(stellar keys address rotation-k2)"

# 5.3 Activate K2 / revoke K1
stellar contract invoke --id "$ENERGY_TOKEN_ID" --network "$NETWORK" \
  --source "$ADMIN_SECRET" -- rotate_admin \
  --new_admin "$(stellar keys address rotation-k2)"

# 5.4 Verify
stellar contract invoke --id "$ENERGY_TOKEN_ID" --network "$NETWORK" \
  --source "$NEW_ADMIN_SECRET" -- get_admin
stellar contract invoke --id "$ENERGY_TOKEN_ID" --network "$NETWORK" \
  --source "$NEW_ADMIN_SECRET" -- is_revoked \
  --signer "$(stellar keys address rotation-k1)"

# 5.5 Replay check
stellar contract invoke --id "$ENERGY_TOKEN_ID" --network "$NETWORK" \
  --source "$ADMIN_SECRET" -- mint --to "<addr>" --amount 1
```

Expected: `mint` fails with `UnauthorisedSigner`.

---

## 6. Post-rotation cleanup

- [ ] Update CI/CD secrets and deployment configs to reference `K2`.
- [ ] Update monitoring/alerting to watch `K2`'s public key.
- [ ] Revoke `K1` in the underlying key management system (HSM/secrets manager).
- [ ] Archive the rotation ticket with: old public key, new public key, timestamps, transaction hashes, and verification output.
- [ ] Confirm `account_rotation_integration_test.rs` passes in CI (see §9).

---

## 7. Rollback procedure

Rollback is only possible **before** `K1` is revoked. Once `rotate_admin` succeeds, `K1` is permanently revoked and cannot be restored.

If rotation fails **before** activation (e.g., `register_signer` succeeded but `rotate_admin` did not):

1. `K1` remains active. No rollback is required.
2. Remove the stale `K2` registration if the contract supports `remove_signer`:

```bash
stellar contract invoke --id "$AUDIT_REGISTRY_ID" --network "$NETWORK" \
  --source "$ADMIN_SECRET" -- remove_signer \
  --signer "$(stellar keys address rotation-k2)"
```

3. Investigate the failure, then retry from §4.2.

If rotation succeeded but `K2` is later found to be compromised, perform a **new rotation** from `K2` to `K3` (§4–§5). Do not attempt to re-activate `K1`.

---

## 8. Emergency procedure (suspected key compromise)

If `K1` is suspected compromised:

1. **Immediately** rotate to a freshly generated `K2` (§3–§5). Do not wait for a maintenance window.
2. Prioritize `audit_registry` if audit integrity is at risk.
3. After rotation, audit recent transactions signed by `K1` for unauthorized anchors/mints.
4. If unauthorized state changes are found, coordinate with the contract upgrade authority to remediate (e.g., revoke affected records) per the incident response process.
5. File a post-incident report and rotate any downstream credentials derived from `K1`.

---

## 9. CI verification

The replay-protection guarantee is covered by the integration test `account_rotation_integration_test.rs`, which:

1. Anchors a record with `K1`.
2. Rotates `K1` → `K2`.
3. Attempts to anchor again with `K1`.
4. Asserts the attempt fails with `ContractError::UnauthorisedSigner`.

This test is part of the `contracts` CI job. Before closing a rotation ticket, confirm the job is green on the release commit:

```bash
cargo test --test account_rotation_integration_test
```

---

## 10. Reference

- `docs/CONTRACT_ACCOUNT_ROTATION.md` — contract-level rotation design and error semantics.
- `account_rotation_integration_test.rs` — replay-protection integration test.
- `ContractError::UnauthorisedSigner` — error returned for revoked/unknown signers.