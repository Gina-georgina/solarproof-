# Governance Parameter Tuning Guide

This guide provides best practices for configuring governance parameters in the SolarProof Community Governance contract. Choosing the right parameters is critical for balancing security, agility, and community participation.

## Parameters Overview

### 1. Quorum Threshold (`QuorumBps`)
The minimum percentage of "Yes" votes required for a proposal to pass, relative to the total number of registered voters.
- **Role**: Prevents small minorities from making significant changes.
- **Default**: 1000 (10%).

### 2. Approval Threshold (`ThresholdBps`)
The percentage of cast votes that must be "Yes" for the proposal to pass (majority rule).
- **Role**: Ensures broad consensus among active voters.
- **Default**: 5100 (51%).

### 3. Voting Duration (`VotingPeriod`)
The length of time (in ledgers) that a proposal remains open for voting.
- **Role**: Balances the need for quick decisions with giving voters enough time to review and cast their votes.
- **Scale**: In Soroban (10s ledger time), 1 day ≈ 8,640 ledgers.

### 4. Execution Timelock (`TimelockSeconds`, issue #831)

The delay, configured in **seconds**, between a proposal being finalized as
`Passed` and `execute()` becoming callable.

- **Parameter**: `timelock_seconds` argument of `initialize()`; retunable at
  runtime via `set_timelock_seconds(admin, seconds)`.
- **Enforcement**: `execute()` returns `ContractError::TimelockActive` while
  `ledger_timestamp < proposal.passed_at + timelock_seconds`. `passed_at` is the
  ledger timestamp recorded when `finalize()` marked the proposal `Passed`.
- **Default**: `172_800` seconds (48 h) when the value is absent from instance
  storage; `0` restores the historical immediate-execution behaviour.
- **Role**: Provides a safety window for the community to review a passed
  proposal and exit (or trigger an emergency pause) before it takes effect.
- **Scale**: seconds map directly to wall-clock time — 24 h = `86_400`,
  48 h = `172_800`, 7 days = `604_800`. The contract caps the value at 30 days
  (`2_592_000` s).

### 5. Minimum Balance (Proposer Requirement)
*Note: Currently enforced socially or through custom front-ends/wrappers in SolarProof.*
- **Role**: Prevents spam by requiring proposers to have a "stake" in the system (e.g., holding a minimum amount of Energy Tokens).

---

## Tuning by DAO Size

### Small DAOs (< 100 Members)
Typically highly active, closely-knit groups where communication is efficient.
- **Goal**: High agility and high participation.
- **Quorum**: High (e.g., 20-30%) because reaching a large portion of 50 people is feasible.
- **Voting Duration**: Short (3-5 days).
- **Timelock**: Minimal (24 hours).

### Medium DAOs (100 - 1000 Members)
A mix of active contributors and passive observers.
- **Goal**: Balance security with participation.
- **Quorum**: Moderate (e.g., 10-15%).
- **Voting Duration**: Moderate (7 days).
- **Timelock**: Moderate (2-3 days).

### Large DAOs (1000+ Members)
High degree of voter apathy and diverse interests.
- **Goal**: Prevent gridlock while maintaining security.
- **Quorum**: Low (e.g., 2-5%) to avoid proposals constantly failing due to lack of turnout.
- **Voting Duration**: Long (10-14 days) to ensure enough reach.
- **Timelock**: Long (7 days) for maximum security.

---

## Example Configurations

| Size | Quorum (BPS) | Threshold (BPS) | Voting Period | Timelock (`timelock_seconds`) |
| :--- | :--- | :--- | :--- | :--- |
| **Small** | 2500 (25%) | 5100 (51%) | 25,920 ledgers (~3 days) | 86,400 s (~24h) |
| **Medium** | 1000 (10%) | 5100 (51%) | 60,480 ledgers (~7 days) | 172,800 s (~48h) |
| **Large** | 300 (3%) | 6000 (60%) | 120,960 ledgers (~14 days) | 604,800 s (~7 days) |

Passing `0` as `timelock_seconds` to `initialize()` disables the delay and
keeps the pre-#831 immediate-execution behaviour — useful for local
development and test harnesses, not for production deployments.

---

## Proposal TTL and Expiry

### How `expires_at` Works (planned — issue #46)

Every proposal will carry an `expires_at: u64` ledger sequence set at creation
time (`env.ledger().sequence() + VotingPeriod`). Once the current ledger passes
`expires_at`:

- `vote()` will reject new votes with `"proposal expired"`.
- `execute()` will reject execution even if the proposal previously passed.
- Any member may call `close_expired_proposal(proposal_id)` to move the status
  to `Expired`, freeing storage and making the state explicit.

### Finalization Expiry Enforcement (issue #890)

`finalize()` now explicitly enforces the voting deadline. Each proposal records
an `ends_at: u64` ledger timestamp derived from the voting period at creation
time. When `finalize()` is called:

- If `env.ledger().timestamp() < proposal.ends_at`, the call is rejected with
  `ContractError::VotingPeriodActive`. A proposal can no longer be finalized
  mid-vote, even by the minter.
- Once the ledger timestamp reaches or passes `proposal.ends_at`, `finalize()`
  proceeds as before (status check, quorum and threshold evaluation).

This closes the gap where a minter could finalize a proposal before all votes
were cast. It also means the voting period is a hard lower bound on how quickly
a proposal can be decided: choose `VotingPeriod` long enough that the community
has time to participate, because finalization is impossible until `ends_at` is
reached. Conversely, a proposal that has already expired can still be
finalized (or closed via `close_expired_proposal`) — expiry does not block
finalization, it only blocks new votes.

### Choosing a Voting Period (TTL)

The `VotingPeriod` parameter directly controls `expires_at`. Use the table
above as a guide. A proposal that expires before enough community members have
voted cannot be revived — choose a voting period long enough for your community
to react.

### Quorum vs. Participation
- **High Quorum**: Highly secure against hostile takeovers but risks "governance gridlock" where nothing passes due to apathy.
- **Low Quorum**: Easy to pass changes, but susceptible to "ninja voting" (small groups passing changes while others aren't looking).

### Duration vs. Agility
- **Longer Durations**: Better for complex technical changes or high-stakes financial decisions. Give the community time to discuss on social channels.
- **Shorter Durations**: Better for operational tweaks or emergency responses.

### Timelocks as a Safety Valve
Always use a time-lock for protocol upgrades or large fund movements. A 48-72 hour window is generally considered the "goldilocks" zone for medium-sized DAOs, allowing enough time for an "emergency pause" or for users to withdraw their stake if they disagree with the outcome. Since #831 the delay is expressed in seconds (`timelock_seconds` at `initialize()`, retunable via `set_timelock_seconds`) and is enforced against the ledger timestamp: `execute()` fails with `ContractError::TimelockActive` until `passed_at + timelock_seconds` has been reached, so a passed proposal can never take effect inside the review window.

---

## 6. Vote Weight Parameters (issue #61)

Starting from v1.1.0, the `community_governance` contract supports
**token-balance-weighted voting**.  Every voter's influence is proportional to
their energy-token balance at the ledger when the proposal was created
(`snapshot_ledger`), capped to prevent single-voter dominance.

### How it works

1. On `propose()` the current ledger sequence is stored as `snapshot_ledger`.
2. On `vote()` the contract looks up the caller's energy-token balance at the
   `snapshot_ledger` using a cross-contract call to the registered
   `TokenContract`.
3. The raw balance is clamped to `[0, VoteWeightCap]`.
4. `yes_weight` / `no_weight` on the proposal are accumulated.
5. On `finalize()` the decision is made using weighted totals:
   `yes_weight / (yes_weight + no_weight) >= threshold_bps / 10000`.

When no `TokenContract` is configured the contract falls back to
**1-account-1-vote** (original behaviour — fully backwards compatible).

### Configuration

| Parameter | Contract method | Default | Description |
|---|---|---|---|
| `TokenContract` | `set_token_contract(admin, address)` | Not set | Energy-token contract to query for balances |
| `VoteWeightCap` | `set_vote_weight_cap(admin, cap)` | `1_000_000` | Max weight per voter (energy-token units) |

### Weight Cap Recommendations

The cap prevents a single large holder from unilaterally deciding every proposal.
Choose the cap based on your cooperative's token distribution:

| Cooperative size | Recommended cap | Rationale |
|---|---|---|
| Small (< 100 members) | `100_000` (100 kWh equivalent) | Even large producers shouldn't dominate |
| Medium (100–1000) | `500_000` (500 kWh equivalent) | Balances participation vs. stake |
| Large (1000+) | `1_000_000` (1 000 kWh equivalent) | Cap is wide — natural distribution limits concentration |

### Example: enabling weighted voting

```bash
# Via the Soroban CLI
soroban contract invoke --id $GOV_CONTRACT_ID \
  -- set_token_contract \
  --admin $ADMIN_ADDRESS \
  --token_contract $TOKEN_CONTRACT_ID

soroban contract invoke --id $GOV_CONTRACT_ID \
  -- set_vote_weight_cap \
  --admin $ADMIN_ADDRESS \
  --cap 500000
```

### Interaction with Quorum and Threshold

* **Quorum** (`QuorumBps`) is still checked against the **head count**
  (`yes_votes + no_votes`), not weighted totals.  This ensures a minimum
  number of participants regardless of their token balance.
* **Threshold** (`ThresholdBps`) is evaluated against the **weighted** totals:
  `yes_weight / (yes_weight + no_weight) >= threshold_bps / 10000`.
* Both conditions must hold for a proposal to `Pass`.

### Disabling weighted voting

Set `TokenContract` to an invalid address or simply do not call
`set_token_contract`.  The contract will use unit weight (1 per vote)
automatically.

---

## 7. Vote Delegation (issue #888)

Cooperative members who cannot participate in every vote can delegate their
voting weight to a trusted representative.  Delegation keeps quorum reachable
in low-turnout cooperatives without lowering the quorum threshold itself.

### How it works

1. A member calls `delegate(delegator, delegatee)` to point their voting
   weight at a representative.
2. The delegator's own weight is **added to** the delegatee's effective weight
   when the delegatee votes.  The delegator does not vote separately while the
   delegation is active.
3. Delegation is **revocable at any time** by the delegator (see below).
4. Delegations are validated at call time — self-delegation and delegation
   cycles are rejected immediately.

### Effective weight aggregation

A voter's effective weight is the sum of:

* their own snapshot balance (clamped to `VoteWeightCap`, as in §6), **plus**
* the snapshot balances of every delegator currently pointing at them.

The aggregated weight is what gets accumulated into `yes_weight` /
`no_weight` when the delegatee calls `vote()`.  Because the per-voter cap is
applied to the voter's *own* balance, a representative who gathers many
delegators can legitimately exceed `VoteWeightCap` in total weight.  Plan your
cap and quorum with that in mind: delegation concentrates influence, so the
cap is a guard on individual holdings, not on delegated blocs.

### Revocation

A delegator can revoke at any time by calling `delegate(delegator, delegator)`
or the dedicated revoke entry point, depending on the contract version.  Once
revoked:

* the delegator's weight is no longer counted toward the former delegatee;
* the delegator may vote directly again, or re-delegate to someone else.

Revocation takes effect for votes cast **after** the revocation.  Votes
already recorded on a proposal are not retroactively recalculated.

### Rejected delegations

The contract rejects the following at call time:

| Case | Behaviour |
|---|---|
| `delegator == delegatee` (self-delegation) | Rejected |
| Delegation that would close a cycle (A → B → … → A) | Rejected |
| Delegator not registered / unknown address | Rejected |

Cycle detection walks the existing delegation chain from the proposed
delegatee; if it reaches the delegator, the call fails.  This guarantees the
delegation graph is always a forest of chains rooted at non-delegating
voters, so effective-weight aggregation always terminates.

### Recommended operational practices

* **Delegate to active, accountable representatives.** Delegation is a trust
  relationship; publish delegate profiles and voting records off-chain so
  members can choose informedly.
* **Keep delegations short-lived for high-stakes votes.** Ask members to
  revoke and vote directly on protocol upgrades or large fund movements.
* **Watch concentration.** If a handful of delegates hold most of the
  delegated weight, consider lowering `VoteWeightCap` or raising
  `ThresholdBps` so a single bloc cannot unilaterally pass proposals.
* **Re-check quorum assumptions.** Delegation raises effective turnout per
  voter but not the head count used for `QuorumBps` (§6).  If your quorum is
  head-count based, delegation alone will not satisfy it — members still need
  to show up or delegate to someone who does.
* **Audit the delegation graph periodically.** Off-chain tooling can read the
  delegation map to spot stale delegations to inactive representatives.
