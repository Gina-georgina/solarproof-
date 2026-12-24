# community_governance

Cooperative on-chain governance — token holders submit proposals and vote. A proposal passes when `yes_votes / total_votes ≥ quorum%` after the voting period ends.

For best practices on configuring these parameters, see the [Governance Parameter Tuning Guide](../governance_tuning_guide.md).

- **SDK:** Soroban SDK 23.1.0 / OpenZeppelin Stellar v0.5.1

---

## Types

### `Proposal`

| Field | Type | Description |
|---|---|---|
| `id` | `u32` | Auto-incremented proposal ID |
| `proposer` | `Address` | Address that submitted the proposal |
| `title` | `String` | Short title |
| `description` | `String` | Full proposal description |
| `yes_votes` | `u32` | Count of approve votes |
| `no_votes` | `u32` | Count of reject votes |
| `end_ledger` | `u32` | Ledger sequence after which voting closes |
| `ends_at` | `u64` | Ledger timestamp (seconds) at which voting closes |
| `passed_at` | `u64` | Ledger timestamp at which the proposal was finalized as `Passed` (issue #831) |
| `status` | `ProposalStatus` | Current status |

### `ProposalStatus`

| Variant | Description |
|---|---|
| `Active` | Voting is open |
| `Passed` | Yes votes met quorum after period ended |
| `Rejected` | Yes votes did not meet quorum |
| `Expired` | No votes were cast before period ended |
| `Cancelled` | Withdrawn by the original proposer before the voting deadline |

---

## Functions

### `initialize(env, admin, quorum, voting_period_ledgers, timelock_seconds)`

One-time setup. Panics if called again.

| Parameter | Type | Description |
|---|---|---|
| `admin` | `Address` | Contract admin |
| `quorum` | `u32` | Minimum yes-vote percentage to pass (1–100) |
| `voting_period_ledgers` | `u32` | Number of ledgers a proposal stays open |
| `timelock_seconds` | `u64` | Delay in seconds between a proposal passing and `execute()` becoming callable (issue #831); `0` disables the delay, `172800` = 48 h |

---

### `propose(env, proposer, title, description) → u32`

Creates a new proposal. Requires `proposer` auth.

| Parameter | Type | Description |
|---|---|---|
| `proposer` | `Address` | Proposal author |
| `title` | `String` | Short title |
| `description` | `String` | Full description |

Returns: new proposal ID (`u32`)  
Panics if the requested duration in days exceeds `max_proposal_days` set in `initialize`.  
Emits event: `("propose", proposal_id)`

**Example:**
```bash
stellar contract invoke --id <CONTRACT_ID> -- propose \
  --proposer GABC...XYZ \
  --title "Add batch anchor support" \
  --description "Allow anchoring multiple readings in one transaction"
```

## Debugging with tracer-sim

Simulate governance calls without submitting a network transaction.

```bash
stellar contract invoke --id <CONTRACT_ID> --source YOUR_SECRET --network testnet \
  --send=no -- propose \
  --proposer GABC...XYZ \
  --title "Add batch anchor support" \
  --description "Allow anchoring multiple readings in one transaction"
```

To estimate the gas and contract resource usage for a proposal or vote:

```bash
stellar contract invoke --id <CONTRACT_ID> --source YOUR_SECRET --network testnet \
  --send=no --cost -- propose \
  --proposer GABC...XYZ \
  --title "Add batch anchor support" \
  --description "Allow anchoring multiple readings in one transaction"
```

---

### `vote(env, voter, proposal_id, approve)`

Casts a vote. Requires `voter` auth. Each address may vote once per proposal.

| Parameter | Type | Description |
|---|---|---|
| `voter` | `Address` | Voter address |
| `proposal_id` | `u32` | Target proposal |
| `approve` | `bool` | `true` = yes, `false` = no |

Emits event: `("vote", (proposal_id, voter, approve))`

---

### `set_vote_weight_cap(env, cap)`

Updates the maximum vote weight applied to a single vote. Requires `admin` auth.

| Parameter | Type | Description |
|---|---|---|
| `cap` | `i128` | New maximum vote weight (must be `>= 1`) |

The new cap is persisted in instance storage and replaces the compile-time `VoteWeightCap` constant for all subsequent `vote` calls. Panics with `"cap must be >= 1"` if `cap < 1`.

Emits event: `("vw_cap", cap)`

**Example:**
```bash
stellar contract invoke --id <CONTRACT_ID> -- set_vote_weight_cap \
  --cap 5000
```

---

### `get_vote_weight_cap(env) → i128`

Returns the currently configured vote weight cap from instance storage.

- **Read-only:** no state is mutated.

**Example:**
```bash
stellar contract invoke --id <CONTRACT_ID> -- get_vote_weight_cap
```

---

### `finalize(env, proposal_id)`

Resolves a proposal after its voting period ends. Anyone can call this.

| Parameter | Type | Description |
|---|---|---|
| `proposal_id` | `u32` | Proposal to finalize |

Sets status to `Passed`, `Rejected`, or `Expired`.  
Emits event: `("final", (proposal_id, status))`

---

### `cancel(env, proposer, proposal_id)`

Cancels an `Active` proposal before its voting deadline (issue #830). Requires
`proposer` auth, and `proposer` must be the address that originally submitted
the proposal.

| Parameter | Type | Description |
|---|---|---|
| `proposer` | `Address` | Original proposer performing the cancellation |
| `proposal_id` | `u32` | Proposal to cancel |

Sets status to `Cancelled`. Cancellation is terminal: the proposal can no
longer be voted on, finalized, or executed.  
Returns `ContractError::NotProposer` when the caller is not the original
proposer, `ContractError::ProposalNotActive` when the proposal has already been
finalized or cancelled, and `ContractError::CancelWindowClosed` once
`ledger.timestamp() >= ends_at`.  
Emits event: `("cancel", (proposal_id, proposer))`

---

### `execute(env, proposal_id)`

Executes a proposal that has been finalized as `Passed`, once the configured
execution time-lock has elapsed (issue #831).

| Parameter | Type | Description |
|---|---|---|
| `proposal_id` | `u32` | Proposal to execute |

Succeeds only when `ledger.timestamp() >= proposal.passed_at + timelock_seconds`
and sets status to `Executed`. Before that boundary the call returns
`ContractError::TimelockActive`.  
Emits event: `("exec", proposal_id)`

---

### `set_timelock_seconds(env, admin, seconds)`

Admin-only runtime tuning of the execution time-lock. Applies to proposals
finalized after the change. Panics on `0` or values above 30 days.  
Emits event: `("tml_set", seconds)`

---

### `get_timelock_seconds(env) → u64`

Returns the configured execution time-lock in seconds (default `172800` ≈ 48 h).

---

### `get_proposal(env, proposal_id) → Option<Proposal>`

Returns the full `Proposal` struct, or `None` if the ID doesn't exist.

---

### `proposal_count(env) → u32`

Returns the total number of proposals created.

---

### `get_voter_count(env, proposal_id) → u32`

Returns the number of unique voters that have participated in a proposal, counted as the set bits in the proposal's voter bitmap.

| Parameter | Type | Description |
|---|---|---|
| `proposal_id` | `u32` | Target proposal |

- **Read-only:** no state is mutated.
- **Bounded:** the bitmap scan is capped by the `MAX_BITMAP_WORDS` constant, so gas cost is bounded regardless of the number of voters.

**Example:**
```bash
stellar contract invoke --id <CONTRACT_ID> -- get_voter_count \
  --proposal_id 1
```

---

### `active_proposals(env) → Vec<u32>`

Returns the IDs of all proposals currently in `Active` status.

- **Read-only:** no state is mutated.
- **Bounded:** the result is capped by the `MAX_ACTIVE_PROPOSALS` constant (default `100`), so gas cost is bounded regardless of how many proposals exist.

Clients should use this view instead of scanning proposals by ID to build an off-chain index of open proposals.

**Example:**
```bash
stellar contract invoke --id <CONTRACT_ID> -- active_proposals
```

---

## Error Codes

| Panic message | Cause |
|---|---|
| `"already initialized"` | `initialize` called more than once |
| `"not initialized"` | Contract called before `initialize` |
| `"quorum must be 1-100"` | `quorum` out of valid range |
| `"already voted"` | Voter has already cast a vote on this proposal |
| `"proposal not found"` | `proposal_id` does not exist |
| `"proposal not active"` | Voting or finalization attempted on a non-`Active` proposal |
| `"voting period ended"` | `vote` called after `end_ledger` |
| `"already finalized"` | `finalize` called on a non-`Active` proposal |
| `"voting still open"` | `finalize` called before `end_ledger` has passed |
| `"cap must be >= 1"` | `set_vote_weight_cap` called with a cap below `1` |
| `"proposal not found"` | `cancel` called with an unknown `proposal_id` |

Typed errors (`ContractError`, returned as `u32` codes instead of panics):

| Code | Variant | Cause |
|---|---|---|
| `1` | `AlreadyVoted` | `vote` cast twice by the same address |
| `2` | `VotingPeriodActive` | `finalize` called before `ends_at` |
| `3` | `NotProposer` | `cancel` called by an address other than the original proposer |
| `4` | `CancelWindowClosed` | `cancel` called after `ends_at` had already passed |
| `5` | `ProposalNotActive` | `cancel` called on a non-`Active` proposal |
| `6` | `TimelockActive` | `execute` called before `passed_at + timelock_seconds` |

---

## Events
Governance events are emitted into the Soroban ledger and can be consumed by off-chain services to track proposal state changes. Consumers should use the event topic and payload to rebuild proposal history.
| Topic | Data | Emitted by |
|---|---|---|
| `"propose"` | `proposal_id: u32` | `propose` |
| `"vote"` | `(proposal_id: u32, voter: Address, approve: bool)` | `vote` |
| `"final"` | `(proposal_id: u32, status: ProposalStatus)` | `finalize` |
| `"cancel"` | `(proposal_id: u32, proposer: Address)` | `cancel` |
| `"exec"` | `proposal_id: u32` | `execute` |
| `"tml_set"` | `seconds: u64` | `set_timelock_seconds` |
| `"upg_prop"` | `(new_wasm_hash: BytesN<32>, unlock_ledger: u32)` | `propose_upgrade` |
| `"upg_cncl"` | `()` | `cancel_upgrade` |
| `"upg_exec"` | `new_wasm_hash: BytesN<32>` | `execute_upgrade` |
| `"vw_cap"` | `cap: i128` | `set_vote_weight_cap` |
