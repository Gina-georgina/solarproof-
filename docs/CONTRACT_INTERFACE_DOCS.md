# Soroban Contract Interface Documentation

This document describes the public interfaces for SolarProof's three Soroban contracts.
It includes function signatures, parameters, return values, error conditions, event names, and example Stellar CLI invocations.

## Event emission and consumption
Soroban contracts publish structured events via `env.events().publish(...)`. These events are attached to ledger entries and can be consumed by indexers, wallet UIs, verifier services, and off-chain analytics.

- Event topics are used to filter relevant actions across contracts.
- Consumers should subscribe to the Soroban event stream or query ledger history through Stellar/Soroban RPC.
- Event payloads are published in transaction logs, not as function return values.

Each contract below documents the topics it emits and the corresponding event data.

## energy_token

### Description
SEP-41 compliant certificate token where 1 token = 1 kWh of verified renewable energy.

### Public functions

- `initialize(admin: Address, minter: Address)`
  - `admin`: contract administrator address
  - `minter`: authorized minter address
  - Returns: `()`
  - Errors: `already initialized` if the contract is already initialized

- `name() -> String`
  - Returns: token name `SolarProof Energy Certificate`

- `symbol() -> String`
  - Returns: token symbol `SPEC`

- `decimals() -> u32`
  - Returns: `7`

- `mint(to: Address, amount: i128)`
  - `to`: recipient account
  - `amount`: amount in token stroops
  - Returns: `()`
  - Authorization: requires `minter` signature
  - Errors: `not initialized`, `amount must be positive`
  - Emits: `mint` event `(to, amount)`

- `burn(from: Address, amount: i128)`
  - `from`: account burning tokens
  - `amount`: burn amount in token stroops
  - Returns: `()`
  - Authorization: requires `from` signature
  - Errors: `amount must be positive`, `no balance`, `insufficient balance`
  - Emits: `burn` event `(from, amount)`

- `transfer(from: Address, to: Address, amount: i128)`
  - `from`: sender address
  - `to`: recipient address
  - `amount`: transfer amount in token stroops
  - Returns: `()`
  - Authorization: requires `from` signature
  - Errors: `amount must be positive`, `no balance`, `insufficient balance`
  - Emits: `transfer` event `(from, to, amount)`

- `balance(account: Address) -> i128`
  - Returns: current token balance for `account`

- `total_supply() -> i128`
  - Returns: total minted minus burned tokens

- `set_minter(new_minter: Address)`
  - `new_minter`: address to authorize as minter
  - Returns: `()`
  - Authorization: requires current `admin` signature
  - Errors: `not initialized`
  - Emits: `minter_updated` event `(old_minter, new_minter)`

- `pause()`
  - Returns: `()`
  - Authorization: requires current `admin` signature
  - Errors: `not initialized`, `already paused`
  - Emits: `paused` event `(admin)`

- `unpause()`
  - Returns: `()`
  - Authorization: requires current `admin` signature
  - Errors: `not initialized`, `not paused`
  - Emits: `unpaused` event `(admin)`

- `admin() -> Address`
  - Returns: current admin address
  - Errors: `not initialized`

### Events

- `mint`: published on successful `mint`
- `burn`: published on successful `burn`
- `transfer`: published on successful `transfer`
- `minter_updated`: published on successful `set_minter`
  - Topics: `(Symbol("minter_updated"),)`
  - Data: `(old_minter: Address, new_minter: Address)`
- `paused`: published on successful `pause`
  - Topics: `(Symbol("paused"),)`
  - Data: `(admin: Address)`
- `unpaused`: published on successful `unpause`
  - Topics: `(Symbol("unpaused"),)`
  - Data: `(admin: Address)`

### Example CLI invocations

```bash
stellar contract invoke --id $TOKEN_ID --source $MINTER_SECRET_KEY --network testnet \
  -- mint --to RECIPIENT_ADDRESS --amount 100000000

stellar contract invoke --id $TOKEN_ID --source $OWNER_SECRET_KEY --network testnet \
  -- set_minter --new_minter NEW_MINTER_ADDRESS
```

## audit_registry

### Description
Immutable on-chain anchor of Ed25519-signed meter readings for later verification.

### Public functions

- `initialize(admin: Address)`
  - `admin`: contract administrator address
  - Returns: `()`
  - Errors: `already initialized`

- `anchor(reading_hash: BytesN<32>, meter_pubkey: BytesN<32>, signature: BytesN<64>, kwh_stroops: i128, meter_id: String, timestamp: u64)`
  - `reading_hash`: SHA-256 digest of `(meter_id || kwh_stroops || timestamp)`
  - `meter_pubkey`: meter device Ed25519 public key
  - `signature`: signature over `reading_hash`
  - `kwh_stroops`: reading energy in stroops (`kwh * 10^7`)
  - `meter_id`: meter identifier string
  - `timestamp`: Unix timestamp of the reading
  - Returns: `()`
  - Errors: `reading already anchored`, `kwh must be positive`, signature verification failure
  - Emits: `anchor` event with `reading_hash`

- `verify(reading_hash: BytesN<32>) -> Option<AuditAnchor>`
  - `reading_hash`: SHA-256 digest used during anchor creation
  - Returns: `Some(AuditAnchor)` when the reading has been anchored, otherwise `None`
  - Use this method to retrieve the on-chain audit record and confirm the anchor exists

- `is_anchored(reading_hash: BytesN<32>) -> bool`
  - `reading_hash`: SHA-256 anchor identifier
  - Returns: `true` if the reading hash has a stored anchor

- `total_anchors() -> u32`
  - Returns the total number of anchored readings

- `admin() -> Address`
  - Returns admin address
  - Errors: `not initialized`

- `rotate_admin(new_admin: Address)`
  - `new_admin`: address to become the new administrator
  - Returns: `()`
  - Authorization: requires current `admin` signature
  - Errors: `not initialized`
  - Emits: `admin_rotated` event `(old_admin, new_admin)`

- `extend_bucket_ttl(bucket_id: u32, threshold: u32, extend_to: u32)`
  - `bucket_id`: bucket index for anchor storage (0-1023)
  - `threshold`: extend only when current TTL is below this value
  - `extend_to`: new TTL in ledgers if extension is applied
  - Requires admin authorization

- `extend_bucket_ttl_with_limits(bucket_id: u32, extend_to: u32, min_extension: u32, max_extension: u32)`
  - `bucket_id`: bucket index for anchor storage (0-1023)
  - `extend_to`: requested TTL in ledgers
  - `min_extension`: minimum extension required to apply the update
  - `max_extension`: maximum allowed extension
  - Requires admin authorization

- `extend_contract_ttl(threshold: u32, extend_to: u32)`
  - `threshold`: extend only when current contract TTL is below this value
  - `extend_to`: new TTL in ledgers for contract instance and code
  - Requires admin authorization

- `extend_contract_ttl_with_limits(extend_to: u32, min_extension: u32, max_extension: u32)`
  - `extend_to`: requested TTL in ledgers
  - `min_extension`: minimum extension required to apply the update
  - `max_extension`: maximum allowed extension
  - Requires admin authorization

### Events

- `anchor`: published on successful `anchor`
  - Topics: `(Symbol("anchor"),)`
  - Data: `(reading_hash: BytesN<32>)`
- `admin_rotated`: published on successful `rotate_admin`
  - Topics: `(Symbol("admin_rotated"),)`
  - Data: `(old_admin: Address, new_admin: Address)`

### Audit anchor record format

- `reading_hash: BytesN<32>`
- `meter_pubkey: BytesN<32>`
- `signature: BytesN<64>`
- `kwh_stroops: i128`
- `meter_id: String`
- `timestamp: u64`
- `anchored_at_ledger: u32`

### Example CLI invocations

```bash
stellar contract invoke --id $REGISTRY_ID --source $METER_SECRET_KEY --network testnet \
  -- anchor --reading_hash 32_BYTE_HEX --meter_pubkey 32_BYTE_HEX --signature 64_BYTE_HEX \
  --kwh_stroops 100000000 --meter_id METER-001 --timestamp 1700000000

stellar contract invoke --id $REGISTRY_ID --network testnet \
  -- verify --reading_hash 32_BYTE_HEX

stellar contract invoke --id $TOKEN_ID --network testnet \
  -- balance --account RECIPIENT_ADDRESS
```

## community_governance

### Description
Cooperative governance contract for proposal creation, voting, and proposal finalization.

### Public types

- `ProposalStatus`: `Active`, `Passed`, `Rejected`, `Expired`, `Cancelled`
- `VoteChoice`: `For`, `Against`, `Abstain`

### Public functions

- `initialize(admin: Address, quorum: u32, voting_period_ledgers: u32, timelock_seconds: u64)`
  - `admin`: contract administrator
  - `quorum`: pass threshold as percentage (1..100)
  - `voting_period_ledgers`: ledger span for voting
  - `timelock_seconds`: execution time-lock in seconds between a proposal
    passing and `execute()` becoming callable (issue #831); `0` disables it
  - Returns: `()`
  - Errors: `already initialized`, `quorum must be 1-100`, `timelock_seconds must be <= 30 days`

- `propose(proposer: Address, title: String, description: String) -> u32`
  - `proposer`: address creating the proposal
  - `title`: proposal title, non-empty
  - `description`: proposal description, non-empty
  - Returns: new proposal ID
  - Authorization: requires `proposer` signature
  - Errors: `title cannot be empty`, `description cannot be empty`

- `vote(voter: Address, proposal_id: u32, vote: VoteChoice)`
  - `voter`: address casting the vote
  - `proposal_id`: target proposal
  - `vote`: `For`, `Against`, or `Abstain`
  - Returns: `()`
  - Authorization: requires `voter` signature
  - Errors: `already voted`, `proposal not found`, `proposal not active`, `voting period ended`

- `finalize(proposal_id: u32)`
  - `proposal_id`: target proposal
  - Returns: `()`
  - Errors: `proposal not found`, `already finalized`, `voting still open`
  - Logic: evaluates quorum on total votes and sets final status
  - Emits: `final` event `(proposal_id, status)`

- `cancel(proposer: Address, proposal_id: u32)`
  - `proposer`: original proposer performing the cancellation
  - `proposal_id`: target proposal
  - Returns: `()`
  - Authorization: requires `proposer` signature; must equal the stored proposer
  - Errors: `NotProposer` (3), `ProposalNotActive` (5), `CancelWindowClosed` (4)
  - Logic: sets status to `Cancelled` while the proposal is `Active` and
    `ledger.timestamp() < ends_at`; cancellation is terminal
  - Emits: `cancelled` event `(proposal_id, proposer)`

- `execute(proposal_id: u32)`
  - `proposal_id`: target proposal
  - Returns: `()`
  - Errors: `proposal not found`, `proposal not passed`, `TimelockActive` (6)
  - Logic: succeeds once `ledger.timestamp() >= passed_at + timelock_seconds`;
    sets status to `Executed` (issue #831 time-lock between pass and execution)
  - Emits: `exec` event `(proposal_id)`

- `set_timelock_seconds(admin: Address, seconds: u64)`
  - `seconds`: new execution time-lock in seconds (1..2_592_000)
  - Returns: `()`
  - Authorization: requires `admin` signature
  - Emits: `timelock_set` event `(seconds)`

- `get_timelock_seconds() -> u64`
  - Returns the configured execution time-lock in seconds (default `172800`)

- `get_proposal(proposal_id: u32) -> Option<Proposal>`
  - Returns stored proposal or `None`

- `proposal_count() -> u32`
  - Returns count of proposals created

- `rotate_admin(new_admin: Address)`
  - `new_admin`: address to become the new administrator
  - Returns: `()`
  - Authorization: requires current `admin` signature
  - Errors: `not initialized`
  - Emits: `admin_rotated` event `(old_admin, new_admin)`

### Events

- `final`: published on successful `finalize`
  - Topics: `(Symbol("final"),)`
  - Data: `(proposal_id: u32, status: ProposalStatus)`
- `cancelled`: published on successful `cancel`
  - Topics: `(Symbol("cancel"),)`
  - Data: `(proposal_id: u32, proposer: Address)`
- `exec`: published on successful `execute`
  - Topics: `(Symbol("exec"),)`
  - Data: `(proposal_id: u32)`
- `admin_rotated`: published on successful `rotate_admin`
  - Topics: `(Symbol("admin_rotated"),)`
  - Data: `(old_admin: Address, new_admin: Address)`

### Example CLI invocations

```bash
stellar contract invoke --id $GOV_ID --source $PROPOSER_SECRET_KEY --network testnet \
  -- propose --proposer PROPOSER_ADDRESS --title "Add new feature" --description "Expand governance rules"

stellar contract invoke --id $GOV_ID --source $VOTER_SECRET_KEY --network testnet \
  -- vote --voter VOTER_ADDRESS --proposal_id 1 --vote For

stellar contract invoke --id $GOV_ID --source $PROPOSER_SECRET_KEY --network testnet \
  -- finalize --proposal_id 1
```

## multisig_admin

### Description
Multi-signature administration contract used to rotate the admin of the other contracts through a threshold of signer approvals.

### Public functions

- `initialize(admin: Address, signers: Vec<Address>, threshold: u32)`
  - `admin`: initial administrator address
  - `signers`: authorized signer addresses
  - `threshold`: number of approvals required to execute an action
  - Returns: `()`
  - Errors: `already initialized`, `threshold must be positive`, `threshold exceeds signer count`

- `rotate_admin(new_admin: Address)`
  - `new_admin`: address to become the new administrator
  - Returns: `()`
  - Authorization: requires the configured signer threshold
  - Errors: `not initialized`, `insufficient approvals`
  - Emits: `admin_rotated` event `(old_admin, new_admin)`

- `admin() -> Address`
  - Returns current admin address
  - Errors: `not initialized`

### Events

- `admin_rotated`: published on successful `rotate_admin`
  - Topics: `(Symbol("admin_rotated"),)`
  - Data: `(old_admin: Address, new_admin: Address)`

### Example CLI invocations

```bash
stellar contract invoke --id $MULTISIG_ID --source $SIGNER_SECRET_KEY --network testnet \
  -- rotate_admin --new_admin NEW_ADMIN_ADDRESS
```

## Event consumption notes

- All events use a single `Symbol` topic identifying the event kind, so indexers can filter by topic without decoding the data payload.
- `minter_updated`, `paused`, `unpaused`, and `admin_rotated` are emitted only after the corresponding state change succeeds; failed invocations emit nothing.
- `admin_rotated` shares the same topic and payload shape across `audit_registry`, `community_governance`, and `multisig_admin`, so a single subscription can track admin changes across all contracts.
- Consumers should decode the data payload as a tuple in the order documented above and should not rely on event ordering across contracts within a ledger.
- To follow admin changes, subscribe to the `admin_rotated` topic on each contract ID and reconcile the `new_admin` value against stored admin state.

## Contract addresses

### Testnet
- `energy_token`: `TESTNET_ENERGY_TOKEN_ID`
- `audit_registry`: `TESTNET_AUDIT_REGISTRY_ID`
- `community_governance`: `TESTNET_COMMUNITY_GOVERNANCE_ID`

### Mainnet
- `energy_token`: `MAINNET_ENERGY_TOKEN_ID`
- `audit_registry`: `MAINNET_AUDIT_REGISTRY_ID`
- `community_governance`: `MAINNET_COMMUNITY_GOVERNANCE_ID`

> Replace the placeholder values with the deployed contract IDs from your environment.
