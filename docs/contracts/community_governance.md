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
| `status` | `ProposalStatus` | Current status |

### `ProposalStatus`

| Variant | Description |
|---|---|
| `Active` | Voting is open |
| `Passed` | Yes votes met quorum after period ended |
| `Rejected` | Yes votes did not meet quorum |
| `Expired` | No votes were cast before period ended |

---

## Functions

### `initialize(env, admin, quorum, voting_period_ledgers, max_proposal_days)`

One-time setup. Panics if called again.

| Parameter | Type | Description |
|---|---|---|
| `admin` | `Address` | Contract admin |
| `quorum` | `u32` | Minimum yes-vote percentage to pass (1–100) |
| `voting_period_ledgers` | `u32` | Number of ledgers a proposal stays open |
| `max_proposal_days` | `u32` | Maximum allowed proposal duration in days (default `30`) |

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

### `finalize(env, proposal_id)`

Resolves a proposal after its voting period ends. Anyone can call this.

| Parameter | Type | Description |
|---|---|---|
| `proposal_id` | `u32` | Proposal to finalize |

Sets status to `Passed`, `Rejected`, or `Expired`.  
Emits event: `("final", (proposal_id, status))`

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
| `"proposal duration exceeds max"` | Requested proposal duration in days exceeds `max_proposal_days` |

---

## Events
Governance events are emitted into the Soroban ledger and can be consumed by off-chain services to track proposal state changes. Consumers should use the event topic and payload to rebuild proposal history.
| Topic | Data | Emitted by |
|---|---|---|
| `"propose"` | `proposal_id: u32` | `propose` |
| `"vote"` | `(proposal_id: u32, voter: Address, approve: bool)` | `vote` |
| `"final"` | `(proposal_id: u32, status: ProposalStatus)` | `finalize` |
| `"upg_prop"` | `(new_wasm_hash: BytesN<32>, unlock_ledger: u32)` | `propose_upgrade` |
| `"upg_cncl"` | `()` | `cancel_upgrade` |
| `"upg_exec"` | `new_wasm_hash: BytesN<32>` | `execute_upgrade` |
