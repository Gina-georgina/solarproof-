# Contract Snapshot Tests

The `energy_token`, `audit_registry`, and `community_governance` test suites
record Soroban ledger and authorization snapshots under each contract's
`test_snapshots/` directory. Contract CI runs all tests and fails if a test
changes, deletes, or adds a snapshot without a corresponding reviewed change.

## Event schema snapshots

In addition to the ledger/authorization snapshots, every contract event schema
has a serialised XDR snapshot committed under `apps/contracts/snapshots/`. These
snapshots pin the exact XDR encoding of each event's topics and data so that any
change to an event's shape or field ordering is caught in review.

The snapshots are organised per contract crate:

```
apps/contracts/snapshots/
  energy_token/
    MinterUpdated.xdr
    Transfer.xdr
    Approval.xdr
    Paused.xdr
  community_governance/
    ProposalCreated.xdr
    Voted.xdr
    ProposalFinalized.xdr
  audit_registry/
    Anchored.xdr
```

### Covered events

| Contract              | Event               |
| --------------------- | ------------------- |
| `energy_token`        | `MinterUpdated`     |
| `energy_token`        | `Transfer`          |
| `energy_token`        | `Approval`          |
| `energy_token`        | `Paused`            |
| `community_governance`| `ProposalCreated`   |
| `community_governance`| `Voted`             |
| `community_governance`| `ProposalFinalized` |
| `audit_registry`      | `Anchored`          |

Each contract crate contains a `snapshot_tests` module with one test per event.
Each test emits the event through the contract, serialises the emitted topics
and data to XDR, and compares the result against the committed snapshot file
`apps/contracts/snapshots/<contract>/<event>.xdr`.

### How the tests behave

- If the snapshot file is missing, the test writes it and passes (so the first
  run bootstraps the snapshot). The generated file must be reviewed and
  committed.
- If the snapshot file exists and the serialised XDR matches, the test passes.
- If the snapshot file exists and the serialised XDR diverges, the test fails,
  causing CI to fail. This is the intended guard against unreviewed event
  schema changes.
- Setting the `UPDATE_SNAPSHOTS` environment variable (to any value) rewrites
  the snapshot file with the current XDR and passes, allowing intentional
  updates to be regenerated.

## Updating snapshots

1. Run `cargo test --all` from `apps/contracts` to identify snapshot changes.
2. Review each changed snapshot alongside the Rust test and intended contract
   behavior. Do not accept snapshot changes solely to make CI pass.
3. Include intentional updates in the same change as the behavior they reflect.
4. Re-run `cargo test --all` and `bash scripts/check-contract-snapshots.sh` from
   the repository root. The check must pass with the reviewed snapshots committed.

### Regenerating event schema snapshots

To intentionally update an event schema snapshot:

1. Run the relevant test with `UPDATE_SNAPSHOTS=1`, e.g.
   `UPDATE_SNAPSHOTS=1 cargo test -p energy_token snapshot_tests`.
2. Review the regenerated `.xdr` files under `apps/contracts/snapshots/`.
3. Commit the updated snapshots together with the contract change that caused
   them.

New public entry points must have focused tests that exercise their behavior;
the resulting snapshots should be committed with those tests.

## WASM binary size snapshots

WASM binary size directly affects Stellar deployment cost, so accidental bloat
is treated as a regression. A dedicated CI job builds each contract in release
mode (`wasm32-unknown-unknown`) and records the resulting binary sizes in a
snapshot file committed to the repository:

- Snapshot file: `apps/contracts/wasm-size-snapshot.json`
- CI job: the `wasm-size-snapshot` job in the contracts workflow, which runs
  `bash scripts/check-wasm-size.sh` from the repository root.

The check compares each contract's current release WASM size against the size
recorded in the snapshot. The job **fails if any contract WASM grows by more
than 5%** versus its snapshot entry. Shrinking binaries are always allowed and
should be recorded by updating the snapshot.

### Updating the size snapshot

The snapshot must be updated deliberately, never to simply make CI pass:

1. Run `bash scripts/check-wasm-size.sh` from the repository root to see which
   contracts exceed the 5% threshold and by how much.
2. Confirm the size change is intentional and justified (e.g. a new feature or
   dependency). Investigate unexpected growth before accepting it.
3. Regenerate the snapshot with `bash scripts/check-wasm-size.sh --update`.
4. Review the diff to `apps/contracts/wasm-size-snapshot.json` and commit it in
   the same change as the code that caused the size change.
5. Re-run `bash scripts/check-wasm-size.sh`; it must pass with the updated
   snapshot committed.

## Fuzz targets

Property-based fuzz targets for the contracts live under `apps/contracts/fuzz/`
and are run in CI by the `contract-fuzz.yml` workflow. Fuzz targets are not
snapshot tests, but they guard the same contract entry points against
unexpected panics and invariant violations.

### `audit_registry` `anchor()`

The `audit_registry` fuzz target exercises `anchor()` with arbitrary 32-byte
inputs and asserts the following properties:

- **Arbitrary 32-byte inputs**: any 32-byte hash is accepted by `anchor()` and
  recorded under the expected bucket without panicking.
- **Duplicate anchors**: anchoring the same hash twice must return the
  duplicate error rather than overwriting or panicking. The target explicitly
  re-anchors each accepted hash and asserts the duplicate error is returned.
- **Bucket boundaries**: the seed corpus includes hash IDs that map to bucket
  index `0`, `512`, and `1023`, plus inputs that exercise bucket wraparound, so
  boundary conditions are covered from the first fuzz iteration.

CI runs the target for at least 60 seconds (`cargo fuzz run ... -- -max_total_time=60`)
and fails on any panic or property violation. When changing `anchor()` or its
bucket mapping, run the fuzz target locally before opening a PR:

```
cd apps/contracts
cargo fuzz run audit_registry_anchor -- -max_total_time=60
```

If the bucket mapping changes, update the boundary seed corpus entries so they
still map to buckets `0`, `512`, and `1023`.
