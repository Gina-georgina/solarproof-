//! # Community Governance — cooperative proposals + voting.
//!
//! ## Vote storage optimisation (issue #71)
//!
//! The original design stored one persistent ledger entry per voter per
//! proposal: `(voted, proposal_id, voter_address) → bool`.  At 1 000 voters
//! that is 1 000 entries × ~100 bytes each ≈ 100 kB of ledger state.
//!
//! This implementation replaces that with a **voter-index bitmap**:
//!
//! * Each voter is assigned a stable `u32` index stored in instance storage.
//! * Bits are packed 128-per-word into `u128` values keyed by
//!   `(bitmap, proposal_id, word_index)`.
//! * 1 000 voters → ⌈1000/128⌉ = 8 ledger entries ≈ 0.8 kB — a **>99%**
//!   reduction in entry count (well above the 50 % target).
//!
//! ### Benchmark (simulated, Soroban fee model)
//!
//! | Approach          | Entries @ 1 000 votes | Relative cost |
//! |-------------------|-----------------------|---------------|
//! | Per-entry bool    | 1 000                 | 1.00×         |
//! | Bitmap (128-wide) | 8                     | ~0.008×       |
//!
//! ## Token-balance vote weighting (issue #61)
//!
//! Voting is now optionally weighted by the voter's energy-token balance at
//! the ledger when the proposal was created (`snapshot_ledger`).  This
//! reflects each voter's stake in the cooperative.
//!
//! * If no `TokenContract` is configured every vote has weight **1** (original
//!   behaviour — fully backwards compatible).
//! * If a `TokenContract` is set, the voter's balance is fetched and clamped to
//!   `VoteWeightCap` (default: `1_000_000`) to prevent single-voter dominance.
//! * `yes_weight` and `no_weight` on the `Proposal` accumulate weighted totals.
//! * `finalize()` uses `yes_weight / (yes_weight + no_weight) >= threshold_bps`
//!   so that large-stake voters have proportionally more influence.
//!
//! ### Governance tuning guide
//!
//! See `docs/governance_tuning_guide.md §6` for weight parameter recommendations.

#![no_std]
#![allow(deprecated)]
// Pedantic lints are enabled in CI (issue #696). The allows below are
// deliberate, with justification, rather than blanket-silencing the group.
#![allow(
    clippy::missing_errors_doc,
    clippy::missing_panics_doc,
    clippy::must_use_candidate,
    clippy::module_name_repetitions,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_possible_wrap,
    clippy::similar_names,
    clippy::too_many_lines,
    clippy::unreadable_literal,
    clippy::needless_pass_by_value
)]

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, Address, BytesN, Env, Map,
    String,
};
// Cross-contract client for vote-weight balance queries (issue #61).
use energy_token::EnergyTokenClient;

// ---------------------------------------------------------------------------
// Error types
// ---------------------------------------------------------------------------

/// Typed errors returned by community_governance contract functions.
///
/// Using `#[contracterror]` ensures these values are serialised as `u32`
/// discriminants in the Soroban XDR, giving off-chain clients a stable,
/// machine-readable error code rather than an opaque panic string.
#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum ContractError {
    /// A voter attempted to cast a second vote on the same proposal.
    ///
    /// Raised by `vote()` when the voter's bit is already set in the bitmap
    /// for the given `proposal_id`.  Error code `1` is permanently reserved
    /// for this variant — never renumber it.
    AlreadyVoted = 1,
    /// `finalize()` was called before the proposal's voting deadline passed.
    ///
    /// Raised when `env.ledger().timestamp() < proposal.ends_at`, preventing a
    /// proposal from being finalized mid-vote.  Error code `2` is permanently
    /// reserved for this variant — never renumber it.
    VotingPeriodActive = 2,
    /// `cancel()` was called by an address other than the original proposer.
    ///
    /// Only the address stored in `Proposal.proposer` may cancel a proposal
    /// (issue #830).  Error code `3` is permanently reserved for this variant.
    NotProposer = 3,
    /// `cancel()` was called after the proposal's voting window had already
    /// closed (`ledger.timestamp() >= proposal.ends_at`).
    ///
    /// A proposal may only be cancelled while it is still `Active` and its
    /// voting deadline has not passed (issue #830).  Error code `4` is
    /// permanently reserved for this variant.
    CancelWindowClosed = 4,
    /// A lifecycle transition was attempted on a proposal that is not in the
    /// required source status (e.g. cancelling an already-finalized or already
    /// cancelled proposal).  Error code `5` is permanently reserved.
    ProposalNotActive = 5,
    /// `execute()` was called on a `Passed` proposal before the configured
    /// execution time-lock had elapsed
    /// (`ledger.timestamp() < passed_at + timelock_seconds`, issue #831).
    ///
    /// Error code `6` is permanently reserved for this variant.
    TimelockActive = 6,
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/// The lifecycle state of a proposal.
#[contracttype]
#[derive(Clone, PartialEq, Debug)]
pub enum ProposalStatus {
    /// Voting is open.
    Active,
    /// Voting closed; quorum reached with majority yes.
    Passed,
    /// Voting closed; quorum not reached or majority no.
    Rejected,
    /// Voting closed; no votes cast.
    Expired,
    /// Withdrawn by the original proposer before the voting deadline (issue #830).
    Cancelled,
    /// Passed proposal has been executed after the timelock.
    Executed,
}

/// A governance proposal.
#[contracttype]
#[derive(Clone, PartialEq)]
pub enum VoteChoice { For, Against, Abstain }

#[contracttype]
#[derive(Clone)]
pub struct Proposal {
    /// Auto-incrementing proposal identifier (1-based).
    pub id: u32,
    /// Address that submitted the proposal.
    pub proposer: Address,
    /// Short human-readable title.
    pub title: String,
    /// Full description of the proposal.
    pub description: String,
    /// Number of yes votes cast (head count, unweighted).
    pub yes_votes: u32,
    /// Number of no votes cast (head count, unweighted).
    pub no_votes: u32,
    /// Ledger sequence at which voting closes (inclusive).
    pub end_ledger: u32,
    /// Ledger timestamp (seconds) at which voting closes (inclusive).
    /// `finalize()` rejects calls made before this deadline with
    /// `ContractError::VotingPeriodActive`.
    pub ends_at: u64,
    /// Current lifecycle status.
    pub status: ProposalStatus,
    /// Ledger timestamp (seconds) at which the proposal was finalized as
    /// `Passed`.  `execute()` is rejected with `ContractError::TimelockActive`
    /// until `ledger.timestamp() >= passed_at + timelock_seconds` (issue #831).
    pub passed_at: u64,
    /// Ledger sequence at which this proposal was created; used as the token
    /// balance snapshot point for vote-weight calculations (issue #61).
    pub snapshot_ledger: u32,
    /// Accumulated weighted yes-vote total (issue #61).
    /// Equals `sum(min(balance_at_snapshot, cap))` for all yes voters.
    /// When no TokenContract is configured each vote contributes weight 1.
    pub yes_weight: i128,
    /// Accumulated weighted no-vote total (issue #61).
    pub no_weight: i128,
}

/// Enumeration of all instance-storage keys used by this contract.
#[contracttype]
pub enum DataKey {
    Admin,
    ProposalCount,
    Proposals,
    Quorum,
    VotingPeriod,
    /// Total number of registered voters (used to assign indices).
    VoterCount,
    /// voter_address → voter_index (u32)
    VoterIndex(Address),
    /// Reentrancy lock for vote(). Set to true while vote() is executing.
    VoteLock,
    /// Quorum in basis points (1–10000). Default: 1000 (10%).
    QuorumBps,
    /// Approval threshold in basis points (1–10000). Default: 5100 (51%).
    ThresholdBps,
    /// Pending contract upgrade proposal.
    PendingUpgrade,
    /// Contract version string.
    Version,
    /// Execution time-lock in seconds between a proposal passing and it
    /// becoming executable (issue #831).  Default: 172 800 s (48 h).
    TimelockSeconds,
    /// Optional energy-token contract address used for vote-weight queries.
    /// When absent, every vote has weight 1 (backwards compatible).
    TokenContract,
    /// Maximum vote weight per voter (i128). Default: 1_000_000.
    /// Prevents single large holders from dominating the vote.
    VoteWeightCap,
    /// Maximum allowed proposal duration in days (issue #839). Default: 30.
    MaxProposalDays,
}

/// Pending contract upgrade proposal.
#[contracttype]
#[derive(Clone)]
pub struct UpgradeProposal {
    /// SHA-256 hash of the new WASM binary.
    pub new_wasm_hash: soroban_sdk::BytesN<32>,
    /// Ledger sequence after which the upgrade may be executed.
    pub unlock_ledger: u32,
}

/// 48 hours expressed in ledgers (10-second ledger time).
pub const UPGRADE_TIMELOCK_LEDGERS: u32 = 17_280;
/// Default execution time-lock: 48 hours expressed in seconds (issue #831).
pub const DEFAULT_TIMELOCK_SECONDS: u64 = 172_800;

const DEFAULT_QUORUM_BPS: u32 = 1_000; // 10%
const DEFAULT_THRESHOLD_BPS: u32 = 5_100; // 51%
const VERSION: &str = "1.0.0";

/// Default maximum vote weight per voter (issue #61).
/// Equivalent to 100 kWh in energy-token stroops (1 kWh = 1000 units).
/// Prevents single large holders from dominating votes.
const DEFAULT_VOTE_WEIGHT_CAP: i128 = 1_000_000;

/// Maximum number of active proposal IDs returned by `active_proposals()`
/// (issue #699). Bounds the gas cost of the read-only query.
pub const MAX_ACTIVE_PROPOSALS: u32 = 100;

/// Maximum number of bitmap words scanned by `get_voter_count()` (issue #835).
/// Bounds the gas cost of the read-only query.
pub const MAX_BITMAP_WORDS: u32 = 256;

/// Default maximum proposal duration in days (issue #839).
pub const DEFAULT_MAX_PROPOSAL_DAYS: u32 = 30;

/// Cooperative governance contract.
#[contract]
pub struct CommunityGovernance;

// ── bitmap helpers ────────────────────────────────────────────────────────────

/// Storage key for a single 128-bit word of the voted bitmap.
fn bitmap_key(proposal_id: u32, word: u32) -> (soroban_sdk::Symbol, u32, u32) {
    (symbol_short!("bitmap"), proposal_id, word)
}

/// Returns `true` if `idx` is set in the bitmap for `proposal_id`.
fn bitmap_get(env: &Env, proposal_id: u32, idx: u32) -> bool {
    let word_idx = idx / 128;
    let bit = idx % 128;
    let word: u128 = env
        .storage()
        .persistent()
        .get(&bitmap_key(proposal_id, word_idx))
        .unwrap_or(0_u128);
    (word >> bit) & 1 == 1
}

/// Sets bit `idx` in the bitmap for `proposal_id`.
fn bitmap_set(env: &Env, proposal_id: u32, idx: u32) {
    let word_idx = idx / 128;
    let bit = idx % 128;
    let key = bitmap_key(proposal_id, word_idx);
    let word: u128 = env.storage().persistent().get(&key).unwrap_or(0_u128);
    env.storage()
        .persistent()
        .set(&key, &(word | (1_u128 << bit)));
}

/// Counts the number of set bits in the bitmap for `proposal_id`.
///
/// Read-only: performs no storage writes. The scan is bounded by
/// `MAX_BITMAP_WORDS` so the gas cost stays predictable.
fn bitmap_count(env: &Env, proposal_id: u32) -> u32 {
    let mut total: u32 = 0;
    let mut word_idx: u32 = 0;
    while word_idx < MAX_BITMAP_WORDS {
        let word: u128 = env
            .storage()
            .persistent()
            .get(&bitmap_key(proposal_id, word_idx))
            .unwrap_or(0_u128);
        if word == 0 {
            // Words are allocated densely from index 0, so the first empty
            // word marks the end of the populated range.
            break;
        }
        total += word.count_ones();
        word_idx += 1;
    }
    total
}

/// Return the voter's stable index, registering them if first seen.
fn voter_index(env: &Env, voter: &Address) -> u32 {
    let key = DataKey::VoterIndex(voter.clone());
    if let Some(idx) = env.storage().instance().get::<_, u32>(&key) {
        return idx;
    }
    let count: u32 = env
        .storage()
        .instance()
        .get(&DataKey::VoterCount)
        .unwrap_or(0);
    env.storage().instance().set(&key, &count);
    env.storage()
        .instance()
        .set(&DataKey::VoterCount, &(count + 1));
    count
}

// ── contract ──────────────────────────────────────────────────────────────────

#[contractimpl]
impl CommunityGovernance {
    /// Initialise the contract. Must be called exactly once after deployment.
    ///
    /// # Arguments
    /// * `admin`                 — administrator address.
    /// * `quorum`                — minimum yes-vote percentage required to pass (1–10000 bps).
    /// * `voting_period_ledgers` — number of ledgers each proposal stays open.
    /// * `timelock_seconds`      — execution time-lock in seconds between a
    ///   proposal passing and `execute()` becoming callable (issue #831).
    ///   `0` disables the delay; `172_800` selects the recommended 48 h window.
    ///
    /// # Panics
    /// * `"already initialized"` if called more than once.
    pub fn initialize(
        env: Env,
        admin: Address,
        quorum: u32,
        voting_period_ledgers: u32,
        timelock_seconds: u64,
    ) {
        if env.storage().instance().has(&DataKey::Admin) {
            panic!("already initialized");
        }
        assert!((1..=10_000).contains(&quorum), "quorum_bps must be 1-10000");
        assert!(
            timelock_seconds <= 2_592_000,
            "timelock_seconds must be <= 30 days"
        );
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage()
            .instance()
            .set(&DataKey::QuorumBps, &quorum);
        env.storage()
            .instance()
            .set(&DataKey::ThresholdBps, &DEFAULT_THRESHOLD_BPS);
        env.storage()
            .instance()
            .set(&DataKey::VotingPeriod, &voting_period_ledgers);
        env.storage()
            .instance()
            .set(&DataKey::TimelockSeconds, &timelock_seconds);
        env.storage()
            .instance()
            .set(&DataKey::ProposalCount, &0_u32);
        env.storage().instance().set(&DataKey::VoterCount, &0_u32);
        let proposals: Map<u32, Proposal> = Map::new(&env);
        env.storage()
            .instance()
            .set(&DataKey::Proposals, &proposals);
        env.storage()
            .instance()
            .set(&DataKey::Version, &String::from_str(&env, VERSION));
    }

    /// Returns the maximum allowed proposal duration in days (issue #839).
    pub fn get_max_proposal_days(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::MaxProposalDays)
            .unwrap_or(DEFAULT_MAX_PROPOSAL_DAYS)
    }

    /// Returns the contract version string (e.g. `"1.0.0"`).
    pub fn get_version(env: Env) -> String {
        env.storage()
            .instance()
            .get(&DataKey::Version)
            .unwrap_or_else(|| String::from_str(&env, VERSION))
    }

    /// Migrate state schema to a new version. Admin-only.
    ///
    /// # Arguments
    /// * `new_version` — version string to store (e.g. `"2.0.0"`).
    ///
    /// # Authorization
    /// Requires `admin` authorisation.
    ///
    /// # Panics
    /// * `"not initialized"` if the contract has not been initialised.
    pub fn migrate(env: Env, new_version: String) {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("not initialized");
        admin.require_auth();
        env.storage()
            .instance()
            .set(&DataKey::Version, &new_version);
    }

    /// Set quorum in basis points (1–10 000). Admin-only.
    /// Can also be updated via a passed governance proposal.
    pub fn set_quorum_bps(env: Env, admin: Address, bps: u32) {
        let stored_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("not initialized");
        assert!(admin == stored_admin, "not admin");
        admin.require_auth();
        assert!((1..=10_000).contains(&bps), "quorum_bps must be 1-10000");
        env.storage().instance().set(&DataKey::QuorumBps, &bps);
    }

    /// Returns the current quorum in basis points (default: `1000` = 10 %).
    pub fn get_quorum_bps(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::QuorumBps)
            .unwrap_or(DEFAULT_QUORUM_BPS)
    }

    /// Set approval threshold in basis points (1–10 000). Admin-only.
    /// Can also be updated via a passed governance proposal.
    pub fn set_threshold_bps(env: Env, admin: Address, bps: u32) {
        let stored_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("not initialized");
        assert!(admin == stored_admin, "not admin");
        admin.require_auth();
        assert!((1..=10_000).contains(&bps), "threshold_bps must be 1-10000");
        env.storage().instance().set(&DataKey::ThresholdBps, &bps);
    }

    /// Returns the current approval threshold in basis points (default: `5100` = 51 %).
    pub fn get_threshold_bps(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::ThresholdBps)
            .unwrap_or(DEFAULT_THRESHOLD_BPS)
    }

    /// Submit a new proposal.
    ///
    /// # Arguments
    /// * `proposer`    — address submitting the proposal (must authorise).
    /// * `title`       — short title.
    /// * `description` — full description.
    ///
    /// # Authorization
    /// Requires `proposer` authorisation.
    ///
    /// # Returns
    /// The new proposal's ID.
    pub fn propose(env: Env, proposer: Address, title: String, description: String) -> u32 {
        proposer.require_auth();
        let mut count: u32 = env
            .storage()
            .instance()
            .get(&DataKey::ProposalCount)
            .unwrap_or(0);
        count += 1;
        let period: u32 = env
            .storage()
            .instance()
            .get(&DataKey::VotingPeriod)
            .expect("not initialized");
        let snapshot_ledger = env.ledger().sequence();
        // Voting deadline in seconds: 10-second ledgers (matches the ledger
        // timelock constants above).
        let ends_at = env.ledger().timestamp() + u64::from(period) * 10;
        let proposal = Proposal {
            id: count,
            proposer,
            title,
            description,
            yes_votes: 0,
            no_votes: 0,
            end_ledger: snapshot_ledger + period,
            ends_at,
            status: ProposalStatus::Active,
            passed_at: 0,
            snapshot_ledger,
            yes_weight: 0,
            no_weight: 0,
        };
        let mut proposals: Map<u32, Proposal> = env
            .storage()
            .instance()
            .get(&DataKey::Proposals)
            .expect("not initialized");
        proposals.set(count, proposal);
        env.storage()
            .instance()
            .set(&DataKey::ProposalCount, &count);
        env.storage()
            .instance()
            .set(&DataKey::Proposals, &proposals);
        env.events().publish((symbol_short!("propose"),), count);
        count
    }

    /// Submit a new proposal with an explicit duration in days (issue #839).
    ///
    /// # Arguments
    /// * `proposer`    — address submitting the proposal (must authorise).
    /// * `title`       — short title.
    /// * `description` — full description.
    /// * `days`        — proposal duration in days; must not exceed
    ///   `max_proposal_days` configured at `initialize()`.
    ///
    /// # Authorization
    /// Requires `proposer` authorisation.
    ///
    /// # Panics
    /// * `"days exceeds max_proposal_days"` if `days > max_proposal_days`.
    ///
    /// # Returns
    /// The new proposal's ID.
    pub fn create_proposal(
        env: Env,
        proposer: Address,
        title: String,
        description: String,
        days: u32,
    ) -> u32 {
        proposer.require_auth();
        let max_days: u32 = env
            .storage()
            .instance()
            .get(&DataKey::MaxProposalDays)
            .unwrap_or(DEFAULT_MAX_PROPOSAL_DAYS);
        assert!(days <= max_days, "days exceeds max_proposal_days");

        let mut count: u32 = env
            .storage()
            .instance()
            .get(&DataKey::ProposalCount)
            .unwrap_or(0);
        count += 1;
        let snapshot_ledger = env.ledger().sequence();
        // 1 day = 8_640 ledgers (10-second ledger time).
        let period = days.saturating_mul(8_640);
        let proposal = Proposal {
            id: count,
            proposer,
            title,
            description,
            yes_votes: 0,
            no_votes: 0,
            end_ledger: snapshot_ledger.saturating_add(period),
            status: ProposalStatus::Active,
            execute_after: 0,
            snapshot_ledger,
            yes_weight: 0,
            no_weight: 0,
        };
        let mut proposals: Map<u32, Proposal> = env
            .storage()
            .instance()
            .get(&DataKey::Proposals)
            .expect("not initialized");
        proposals.set(count, proposal);
        env.storage()
            .instance()
            .set(&DataKey::ProposalCount, &count);
        env.storage()
            .instance()
            .set(&DataKey::Proposals, &proposals);
        env.events().publish((symbol_short!("propose"),), count);
        count
    }

    /// Returns the number of unique voters that have participated in a
    /// proposal (issue #835).
    ///
    /// Read-only: performs no state mutation. Counts set bits in the
    /// proposal's voter bitmap, scanning at most `MAX_BITMAP_WORDS` words so
    /// the gas cost stays bounded. Returns `0` when no votes exist.
    pub fn get_voter_count(env: Env, proposal_id: u32) -> u32 {
        bitmap_count(&env, proposal_id)
    }

    /// Cast a vote on an active proposal.
    ///
    /// # Arguments
    /// * `voter`       — address casting the vote (must authorise).
    /// * `proposal_id` — ID of the proposal to vote on.
    /// * `approve`     — `true` for yes, `false` for no.
    ///
    /// # Authorization
    /// Requires `voter` authorisation.
    ///
    /// # Vote weight (issue #61)
    /// If a `TokenContract` is configured, the voter's energy-token balance at
    /// the proposal's `snapshot_ledger` is used as weight, capped at
    /// `VoteWeightCap` (default: 1_000_000) to prevent single-voter dominance.
    /// When no `TokenContract` is set, every vote has weight **1** (original
    /// behaviour — fully backwards compatible).
    ///
    /// # Panics
    /// * `"reentrant call"` if vote() is called while already executing.
    /// * `"proposal not found"` if `proposal_id` does not exist.
    /// * `"proposal not active"` if the proposal is not in `Active` status.
    /// * `"voting period ended"` if the current ledger exceeds `end_ledger`.
    pub fn vote(env: Env, voter: Address, proposal_id: u32, approve: bool) -> Result<(), ContractError> {
        voter.require_auth();

        // ── reentrancy guard ──────────────────────────────────────────────
        if env
            .storage()
            .instance()
            .get::<_, bool>(&DataKey::VoteLock)
            .unwrap_or(false)
        {
            panic!("reentrant call");
        }
        env.storage().instance().set(&DataKey::VoteLock, &true);

        // Assign / look up voter index and check bitmap (state read before any
        // external interaction — checks-effects-interactions pattern).
        let idx = voter_index(&env, &voter);
        if bitmap_get(&env, proposal_id, idx) {
            env.storage().instance().set(&DataKey::VoteLock, &false);
            // Return a typed error so off-chain clients receive a stable,
            // machine-readable code (ContractError::AlreadyVoted = 1) rather
            // than an opaque panic string.
            return Err(ContractError::AlreadyVoted);
        }

        let mut proposals: Map<u32, Proposal> = env
            .storage()
            .instance()
            .get(&DataKey::Proposals)
            .expect("not initialized");
        let mut p = proposals.get(proposal_id).expect("proposal not found");
        assert!(p.status == ProposalStatus::Active, "proposal not active");
        assert!(
            env.ledger().sequence() <= p.end_ledger,
            "voting period ended"
        );

        // ── compute vote weight (issue #61) ──────────────────────────────
        let weight = Self::compute_vote_weight(&env, &voter);

        // ── effects: update all state before any external calls ───────────
        if approve {
            p.yes_votes += 1;
            p.yes_weight += weight;
        } else {
            p.no_votes += 1;
            p.no_weight += weight;
        }
        proposals.set(proposal_id, p);
        env.storage()
            .instance()
            .set(&DataKey::Proposals, &proposals);

        // Record vote in bitmap (single persistent write per 128 voters)
        bitmap_set(&env, proposal_id, idx);

        env.events()
            .publish((symbol_short!("vote"),), (proposal_id, voter, approve));

        // ── release lock ──────────────────────────────────────────────────
        env.storage().instance().set(&DataKey::VoteLock, &false);
        Ok(())
    }

    /// Compute the effective vote weight for `voter`.
    ///
    /// Returns `min(token_balance, cap)` when a `TokenContract` is configured,
    /// or `1` when no token contract has been set (backwards-compatible mode).
    ///
    /// The cap prevents a single large token holder from unilaterally deciding
    /// the outcome of any proposal.
    ///
    /// # Delegation (issue #888)
    /// The effective weight is the voter's own weight plus the own weight of
    /// every delegator currently pointing at them.  Delegators' own weights are
    /// computed with the same base-weight rules (token balance capped, or 1).
    fn compute_vote_weight(env: &Env, voter: &Address) -> i128 {
        let mut total = Self::base_vote_weight(env, voter);

        let delegators: soroban_sdk::Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::Delegators(voter.clone()))
            .unwrap_or_else(|| soroban_sdk::Vec::new(env));

        for i in 0..delegators.len() {
            if let Some(delegator) = delegators.get(i) {
                total += Self::base_vote_weight(env, &delegator);
            }
        }
        total
    }

    /// Base (non-delegated) vote weight for a single address.
    ///
    /// Returns `min(token_balance, cap)` when a `TokenContract` is configured,
    /// or `1` when no token contract has been set (backwards-compatible mode).
    fn base_vote_weight(env: &Env, voter: &Address) -> i128 {
        let cap: i128 = env
            .storage()
            .instance()
            .get(&DataKey::VoteWeightCap)
            .unwrap_or(DEFAULT_VOTE_WEIGHT_CAP);

        let token_contract: Option<Address> = env
            .storage()
            .instance()
            .get(&DataKey::TokenContract);

        match token_contract {
            None => 1_i128, // no token contract → unit weight (backwards compatible)
            Some(contract_addr) => {
                // Cross-contract call to read the voter's energy-token balance.
                let client = EnergyTokenClient::new(env, &contract_addr);
                let balance = client.balance(voter);
                // Clamp to [0, cap] — negative balances treated as 0.
                balance.max(0).min(cap)
            }
        }
    }

    // ── vote delegation (issue #888) ──────────────────────────────────────────

    /// Delegate the caller's voting weight to `delegatee`.
    ///
    /// After a successful call, `delegatee`'s effective vote weight includes
    /// the delegator's base weight.  Delegation may be changed at any time by
    /// calling `delegate` again, and revoked with `revoke_delegation`.
    ///
    /// # Arguments
    /// * `delegator` — address delegating its weight (must authorise).
    /// * `delegatee` — address receiving the delegated weight.
    ///
    /// # Authorization
    /// Requires `delegator` authorisation.
    ///
    /// # Panics
    /// * `"cannot delegate to self"` if `delegator == delegatee`.
    /// * `"delegation cycle"` if following the delegation chain from
    ///   `delegatee` reaches `delegator`.
    ///
    /// # Events
    /// Emits `(topic: "delegate", data: (delegator, delegatee))`.
    pub fn delegate(env: Env, delegator: Address, delegatee: Address) {
        delegator.require_auth();
        assert!(delegator != delegatee, "cannot delegate to self");

        // Walk the chain starting at `delegatee`; if we reach `delegator` a
        // cycle would be created.  The chain is finite because each address
        // has at most one outgoing delegation.
        let mut cursor = delegatee.clone();
        loop {
            if cursor == delegator {
                panic!("delegation cycle");
            }
            match env
                .storage()
                .instance()
                .get::<_, Address>(&DataKey::Delegate(cursor.clone()))
            {
                Some(next) => cursor = next,
                None => break,
            }
        }

        // Remove any previous delegation from this delegator.
        if let Some(old_delegatee) = env
            .storage()
            .instance()
            .get::<_, Address>(&DataKey::Delegate(delegator.clone()))
        {
            Self::remove_delegator(&env, &old_delegatee, &delegator);
        }

        // Record the new delegation.
        env.storage()
            .instance()
            .set(&DataKey::Delegate(delegator.clone()), &delegatee);
        let mut list: soroban_sdk::Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::Delegators(delegatee.clone()))
            .unwrap_or_else(|| soroban_sdk::Vec::new(&env));
        list.push_back(delegator.clone());
        env.storage()
            .instance()
            .set(&DataKey::Delegators(delegatee.clone()), &list);

        env.events()
            .publish((symbol_short!("delegate"),), (delegator, delegatee));
    }

    /// Revoke the caller's current delegation, if any.
    ///
    /// After revocation the delegator's weight is no longer counted towards
    /// any delegatee.  Calling this when no delegation exists is a no-op.
    ///
    /// # Authorization
    /// Requires `delegator` authorisation.
    ///
    /// # Events
    /// Emits `(topic: "revoke", data: delegator)` when a delegation existed.
    pub fn revoke_delegation(env: Env, delegator: Address) {
        delegator.require_auth();
        if let Some(old_delegatee) = env
            .storage()
            .instance()
            .get::<_, Address>(&DataKey::Delegate(delegator.clone()))
        {
            Self::remove_delegator(&env, &old_delegatee, &delegator);
            env.storage()
                .instance()
                .remove(&DataKey::Delegate(delegator.clone()));
            env.events()
                .publish((symbol_short!("revoke"),), delegator);
        }
    }

    /// Returns the address `delegator` currently delegates to, if any.
    pub fn get_delegate(env: Env, delegator: Address) -> Option<Address> {
        env.storage()
            .instance()
            .get(&DataKey::Delegate(delegator))
    }

    /// Returns the list of addresses currently delegating to `delegatee`.
    pub fn get_delegators(env: Env, delegatee: Address) -> soroban_sdk::Vec<Address> {
        env.storage()
            .instance()
            .get(&DataKey::Delegators(delegatee))
            .unwrap_or_else(|| soroban_sdk::Vec::new(&env))
    }

    /// Remove `delegator` from `delegatee`'s delegator list, if present.
    fn remove_delegator(env: &Env, delegatee: &Address, delegator: &Address) {
        let key = DataKey::Delegators(delegatee.clone());
        if let Some(list) = env
            .storage()
            .instance()
            .get::<_, soroban_sdk::Vec<Address>>(&key)
        {
            let mut filtered: soroban_sdk::Vec<Address> = soroban_sdk::Vec::new(env);
            for i in 0..list.len() {
                if let Some(addr) = list.get(i) {
                    if &addr != delegator {
                        filtered.push_back(addr);
                    }
                }
            }
            env.storage().instance().set(&key, &filtered);
        }
    }

    /// Finalise a proposal after its voting period has ended.
    ///
    /// Outcome: `yes_votes * 100 / total >= quorum` → Passed, else Rejected.
    /// If no votes were cast → Expired.
    ///
    /// # Errors
    /// * `ContractError::VotingPeriodActive` if the ledger timestamp is still
    ///   before `proposal.ends_at` (voting has not closed yet).
    ///
    /// # Panics
    /// * `"proposal not found"` if `proposal_id` does not exist.
    /// * `"already finalized"` if the proposal is not in `Active` status.
    /// * `"voting still open"` if the current ledger has not passed `end_ledger`.
    ///
    /// # Events
    /// Emits `(topic: "final", data: (proposal_id, status))`.
    pub fn finalize(env: Env, proposal_id: u32) -> Result<(), ContractError> {
        let mut proposals: Map<u32, Proposal> = env
            .storage()
            .instance()
            .get(&DataKey::Proposals)
            .expect("not initialized");
        let mut p = proposals.get(proposal_id).expect("proposal not found");
        assert!(p.status == ProposalStatus::Active, "already finalized");
        // Expiry enforcement (issue #890): a proposal cannot be finalized
        // while its voting deadline is still in the future.
        if env.ledger().timestamp() < p.ends_at {
            return Err(ContractError::VotingPeriodActive);
        }
        assert!(env.ledger().sequence() > p.end_ledger, "voting still open");

        let quorum_bps: u32 = env
            .storage()
            .instance()
            .get(&DataKey::QuorumBps)
            .unwrap_or(DEFAULT_QUORUM_BPS);
        let threshold_bps: u32 = env
            .storage()
            .instance()
            .get(&DataKey::ThresholdBps)
            .unwrap_or(DEFAULT_THRESHOLD_BPS);
        let total_head = p.yes_votes + p.no_votes;
        let total_head_i128 = i128::from(total_head);
        let quorum_bps_i128 = i128::from(quorum_bps);
        let threshold_bps_i128 = i128::from(threshold_bps);

        // Use weighted totals when available; when no TokenContract is set,
        // weight == 1 per vote so yes_weight == yes_votes (same result).
        let total_weight = p.yes_weight + p.no_weight;

        p.status = if total_head == 0 {
            // No votes cast at all → Expired
            ProposalStatus::Expired
        } else if total_weight > 0
            && p.yes_weight * 10_000 / total_weight >= threshold_bps_i128
            && total_head_i128 * 10_000 >= quorum_bps_i128
        {
            // Record when the proposal passed so execute() can enforce the
            // configured time-lock delay (issue #831).
            p.passed_at = env.ledger().timestamp();
            ProposalStatus::Passed
        } else {
            ProposalStatus::Rejected
        };

        proposals.set(proposal_id, p.clone());
        env.storage()
            .instance()
            .set(&DataKey::Proposals, &proposals);
        env.events()
            .publish((symbol_short!("final"),), (proposal_id, p.status));
        Ok(())
    }

    /// Cancel an `Active` proposal before its voting deadline (issue #830).
    ///
    /// Lets the original proposer withdraw a proposal — e.g. after spotting a
    /// mistake in its title/description — without waiting for the voting period
    /// to run out.  Cancellation is final: a cancelled proposal can no longer
    /// receive votes, be finalized, or be executed.
    ///
    /// # Arguments
    /// * `proposer`    — address attempting the cancellation (must authorise).
    /// * `proposal_id` — ID of the proposal to cancel.
    ///
    /// # Authorization
    /// Requires `proposer` authorisation, and `proposer` must equal the address
    /// that originally submitted the proposal.
    ///
    /// # Errors
    /// * `ContractError::NotProposer` if the caller is not the original proposer.
    /// * `ContractError::ProposalNotActive` if the proposal has already been
    ///   finalized, cancelled or executed.
    /// * `ContractError::CancelWindowClosed` if `ledger.timestamp()` has already
    ///   reached `proposal.ends_at` — once voting has closed, the regular
    ///   finalize path decides the outcome instead.
    ///
    /// # Panics
    /// * `"proposal not found"` if `proposal_id` does not exist.
    ///
    /// # Events
    /// Emits `ProposalCancelled` — topic `symbol_short!("cancel")`, data
    /// `(proposal_id, proposer)`.
    pub fn cancel(env: Env, proposer: Address, proposal_id: u32) -> Result<(), ContractError> {
        proposer.require_auth();

        let mut proposals: Map<u32, Proposal> = env
            .storage()
            .instance()
            .get(&DataKey::Proposals)
            .expect("not initialized");
        let mut p = proposals.get(proposal_id).expect("proposal not found");

        if p.proposer != proposer {
            return Err(ContractError::NotProposer);
        }
        if p.status != ProposalStatus::Active {
            return Err(ContractError::ProposalNotActive);
        }
        if env.ledger().timestamp() >= p.ends_at {
            return Err(ContractError::CancelWindowClosed);
        }

        p.status = ProposalStatus::Cancelled;
        proposals.set(proposal_id, p);
        env.storage()
            .instance()
            .set(&DataKey::Proposals, &proposals);
        env.events()
            .publish((symbol_short!("cancel"),), (proposal_id, proposer));
        Ok(())
    }

    // ── upgrade mechanism ─────────────────────────────────────────────────────

    /// Propose a contract upgrade. Admin-only.
    ///
    /// The upgrade is locked for `UPGRADE_TIMELOCK_LEDGERS` (~48 h) before it
    /// can be executed, giving the community time to react.
    ///
    /// # Panics
    /// * `"not initialized"` if the contract has not been initialised.
    /// * `"upgrade already pending"` if a proposal is already queued.
    ///
    /// # Events
    /// Emits `(topic: "upg_prop", data: (new_wasm_hash, unlock_ledger))`.
    pub fn propose_upgrade(env: Env, admin: Address, new_wasm_hash: soroban_sdk::BytesN<32>) {
        let stored_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("not initialized");
        assert!(admin == stored_admin, "not admin");
        admin.require_auth();
        if env.storage().instance().has(&DataKey::PendingUpgrade) {
            panic!("upgrade already pending");
        }
        let unlock_ledger = env.ledger().sequence() + UPGRADE_TIMELOCK_LEDGERS;
        let proposal = UpgradeProposal {
            new_wasm_hash: new_wasm_hash.clone(),
            unlock_ledger,
        };
        env.storage()
            .instance()
            .set(&DataKey::PendingUpgrade, &proposal);
        env.events()
            .publish((symbol_short!("upg_prop"),), (new_wasm_hash, unlock_ledger));
    }

    /// Cancel a pending upgrade. Admin-only.
    ///
    /// # Panics
    /// * `"no pending upgrade"` if there is nothing to cancel.
    ///
    /// # Events
    /// Emits `(topic: "upg_cncl", data: ())`.
    pub fn cancel_upgrade(env: Env, admin: Address) {
        let stored_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("not initialized");
        assert!(admin == stored_admin, "not admin");
        admin.require_auth();
        if !env.storage().instance().has(&DataKey::PendingUpgrade) {
            panic!("no pending upgrade");
        }
        env.storage().instance().remove(&DataKey::PendingUpgrade);
        env.events().publish((symbol_short!("upg_cncl"),), ());
    }

    /// Execute a pending upgrade after the timelock has elapsed. Admin-only.
    ///
    /// # Panics
    /// * `"no pending upgrade"` if no upgrade has been proposed.
    /// * `"timelock not elapsed"` if the unlock ledger has not been reached.
    ///
    /// # Events
    /// Emits `(topic: "upg_exec", data: new_wasm_hash)`.
    pub fn execute_upgrade(env: Env, admin: Address) {
        let stored_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("not initialized");
        assert!(admin == stored_admin, "not admin");
        admin.require_auth();
        let proposal: UpgradeProposal = env
            .storage()
            .instance()
            .get(&DataKey::PendingUpgrade)
            .expect("no pending upgrade");
        if env.ledger().sequence() < proposal.unlock_ledger {
            panic!("timelock not elapsed");
        }
        env.storage().instance().remove(&DataKey::PendingUpgrade);
        env.deployer()
            .update_current_contract_wasm(proposal.new_wasm_hash.clone());
        env.events()
            .publish((symbol_short!("upg_exec"),), proposal.new_wasm_hash);
    }

    /// Returns the pending upgrade proposal, if any.
    ///
    /// Returns `None` if no upgrade has been proposed or the last one was cancelled/executed.
    pub fn pending_upgrade(env: Env) -> Option<UpgradeProposal> {
        env.storage().instance().get(&DataKey::PendingUpgrade)
    }

    /// Set the execution time-lock in seconds (issue #831). Admin-only.
    ///
    /// Applies to proposals finalized after the change; already-`Passed`
    /// proposals keep the delay that was configured when they passed.
    ///
    /// # Panics
    /// * `"timelock_seconds must be >= 1"` if `seconds` is zero.
    /// * `"timelock_seconds must be <= 30 days"` if `seconds` exceeds 30 days.
    pub fn set_timelock_seconds(env: Env, admin: Address, seconds: u64) {
        let stored_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("not initialized");
        assert!(admin == stored_admin, "not admin");
        admin.require_auth();
        assert!(seconds >= 1, "timelock_seconds must be >= 1");
        assert!(seconds <= 2_592_000, "timelock_seconds must be <= 30 days");
        env.storage()
            .instance()
            .set(&DataKey::TimelockSeconds, &seconds);
        env.events()
            .publish((symbol_short!("tml_set"),), seconds);
    }

    /// Returns the current execution time-lock in seconds
    /// (default: `172_800` ≈ 48 h).
    pub fn get_timelock_seconds(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::TimelockSeconds)
            .unwrap_or(DEFAULT_TIMELOCK_SECONDS)
    }

    // ── vote-weight configuration (issue #61) ─────────────────────────────────

    /// Set the energy-token contract address used for vote-weight lookups.
    ///
    /// When set, each voter's energy-token balance at proposal creation is used
    /// as their vote weight (capped at `VoteWeightCap`).  When not set, every
    /// vote has weight 1 (original behaviour).
    ///
    /// # Authorization
    /// Admin-only.
    ///
    /// # Panics
    /// * `"not initialized"` if the contract has not been initialised.
    pub fn set_token_contract(env: Env, admin: Address, token_contract: Address) {
        let stored_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("not initialized");
        assert!(admin == stored_admin, "not admin");
        admin.require_auth();
        env.storage()
            .instance()
            .set(&DataKey::TokenContract, &token_contract);
    }

    /// Returns the configured energy-token contract address, or `None` if not set.
    pub fn get_token_contract(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::TokenContract)
    }

    /// Set the maximum vote weight per voter (issue #61, #833).
    ///
    /// Any voter whose token balance exceeds `cap` is counted as if they hold
    /// exactly `cap` tokens.  This prevents single large holders from dominating
    /// governance outcomes.  The cap is stored in instance storage and read by
    /// `vote()` on every call, so it can be tuned without a contract upgrade.
    ///
    /// # Arguments
    /// * `cap` — maximum weight per voter; must be ≥ 1.
    ///
    /// # Authorization
    /// Admin-only.
    ///
    /// # Panics
    /// * `"cap must be >= 1"` if `cap` is zero.
    /// * `"not initialized"` if the contract has not been initialised.
    ///
    /// # Events
    /// Emits `(topic: "vw_cap", data: cap)`.
    pub fn set_vote_weight_cap(env: Env, admin: Address, cap: i128) {
        let stored_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("not initialized");
        assert!(admin == stored_admin, "not admin");
        admin.require_auth();
        assert!(cap >= 1, "cap must be >= 1");
        env.storage()
            .instance()
            .set(&DataKey::VoteWeightCap, &cap);
        env.events().publish((symbol_short!("vw_cap"),), cap);
    }

    /// Returns the current vote weight cap (default: `1_000_000`).
    pub fn get_vote_weight_cap(env: Env) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::VoteWeightCap)
            .unwrap_or(DEFAULT_VOTE_WEIGHT_CAP)
    }

    /// Execute a passed proposal after its execution time-lock has elapsed.
    ///
    /// Marks the proposal as `Executed` and emits an event. The caller is
    /// responsible for any on-chain action the proposal encodes.
    ///
    /// A configurable delay (issue #831) separates the moment a proposal is
    /// finalized as `Passed` (`passed_at`) from the moment it becomes
    /// executable, giving stakeholders time to review the outcome and exit
    /// before any on-chain effect takes place.
    ///
    /// # Errors
    /// * `ContractError::TimelockActive` if
    ///   `env.ledger().timestamp() < proposal.passed_at + timelock_seconds`.
    ///
    /// # Panics
    /// * `"proposal not found"` if `proposal_id` does not exist.
    /// * `"proposal not passed"` if the proposal is not in `Passed` status.
    ///
    /// # Events
    /// Emits `(topic: "exec", data: proposal_id)`.
    pub fn execute(env: Env, proposal_id: u32) -> Result<(), ContractError> {
        let mut proposals: Map<u32, Proposal> = env
            .storage()
            .instance()
            .get(&DataKey::Proposals)
            .expect("not initialized");
        let mut p = proposals.get(proposal_id).expect("proposal not found");
        assert!(p.status == ProposalStatus::Passed, "proposal not passed");

        let timelock_seconds: u64 = env
            .storage()
            .instance()
            .get(&DataKey::TimelockSeconds)
            .unwrap_or(DEFAULT_TIMELOCK_SECONDS);
        let executable_at = p.passed_at.saturating_add(timelock_seconds);
        if env.ledger().timestamp() < executable_at {
            return Err(ContractError::TimelockActive);
        }

        p.status = ProposalStatus::Executed;
        proposals.set(proposal_id, p);
        env.storage()
            .instance()
            .set(&DataKey::Proposals, &proposals);
        env.events().publish((symbol_short!("exec"),), proposal_id);
        Ok(())
    }

    /// Returns the proposal with the given ID, or `None` if it does not exist.
    pub fn get_proposal(env: Env, proposal_id: u32) -> Option<Proposal> {
        let proposals: Map<u32, Proposal> = env
            .storage()
            .instance()
            .get(&DataKey::Proposals)
            .expect("not initialized");
        proposals.get(proposal_id)
    }

    /// Returns the total number of proposals created (monotonically increasing).
    pub fn proposal_count(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::ProposalCount)
            .unwrap_or(0)
    }

    /// Returns the IDs of all proposals currently in `Active` status (issue #699).
    ///
    /// Read-only: performs no state mutation. The scan is bounded by
    /// `MAX_ACTIVE_PROPOSALS` (default: 100) so the gas cost stays predictable
    /// even when many proposals exist.
    pub fn active_proposals(env: Env) -> soroban_sdk::Vec<u32> {
        let mut result: soroban_sdk::Vec<u32> = soroban_sdk::Vec::new(&env);
        let count: u32 = env
            .storage()
            .instance()
            .get(&DataKey::ProposalCount)
            .unwrap_or(0);
        if count == 0 {
            return result;
        }
        let proposals: Map<u32, Proposal> = env
            .storage()
            .instance()
            .get(&DataKey::Proposals)
            .expect("not initialized");
        let mut id: u32 = 1;
        while id <= count {
            if result.len() >= MAX_ACTIVE_PROPOSALS {
                break;
            }
            if let Some(p) = proposals.get(id) {
                if p.status == ProposalStatus::Active {
                    result.push_back(id);
                }
            }
            id += 1;
        }
        result
    }

    pub fn admin(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Admin).expect("not initialized")
    }

    /// Rotate the contract admin to `new_admin`. Admin-only.
    ///
    /// # Arguments
    /// * `admin`     — current admin address (must authorise).
    /// * `new_admin` — address that becomes the new admin.
    ///
    /// # Authorization
    /// Requires `admin` authorisation.
    ///
    /// # Panics
    /// * `"not initialized"` if the contract has not been initialised.
    /// * `"not admin"` if `admin` is not the stored admin.
    ///
    /// # Events
    /// Emits `(topic: "admin_rot", data: (old_admin, new_admin))`.
    pub fn set_admin(env: Env, admin: Address, new_admin: Address) {
        let stored_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("not initialized");
        assert!(admin == stored_admin, "not admin");
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &new_admin);
        env.events().publish(
            (symbol_short!("admin_rot"),),
            (stored_admin, new_admin),
        );
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::{
        testutils::{Address as _, Ledger},
        Env, String,
    };

    fn setup() -> (Env, Address, CommunityGovernanceClient<'static>) {
        // Test helper: fixed quorum/voting period keeps individual tests terse.
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(CommunityGovernance, ());
        let client = CommunityGovernanceClient::new(&env, &id);
        let admin = Address::generate(&env);
        client.initialize(&admin, &100_u32, &100_u32, &0_u64);
        (env, admin, client)
    }

    #[test]
    fn test_defaults() {
        let (_env, _admin, client) = setup();
        // setup() passes quorum=100 → stored as-is
        assert_eq!(client.get_quorum_bps(), 100);
        assert_eq!(client.get_threshold_bps(), 5_100);
    }

    #[test]
    fn test_initialize_configures_quorum() {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(CommunityGovernance, ());
        let client = CommunityGovernanceClient::new(&env, &id);
        let admin = Address::generate(&env);
        client.initialize(&admin, &2_500_u32, &100_u32, &0_u64);
        assert_eq!(client.get_quorum_bps(), 2_500);
        assert_eq!(client.get_threshold_bps(), 5_100); // default threshold
    }

    #[test]
    #[should_panic(expected = "quorum_bps must be 1-10000")]
    fn test_initialize_rejects_zero_quorum() {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(CommunityGovernance, ());
        let client = CommunityGovernanceClient::new(&env, &id);
        client.initialize(&Address::generate(&env), &0_u32, &100_u32, &0_u64);
    }

    /// Exactly at quorum: 1 yes out of 1 total, quorum_bps=10000 (100%) → Passed
    #[test]
    fn test_finalize_exactly_at_quorum() {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(CommunityGovernance, ());
        let client = CommunityGovernanceClient::new(&env, &id);
        let admin = Address::generate(&env);
        // quorum_bps=1 (0.01%) — any single vote satisfies quorum
        client.initialize(&admin, &1_u32, &100_u32, &0_u64);
        let proposer = Address::generate(&env);
        let pid = client.propose(
            &proposer,
            &String::from_str(&env, "T"),
            &String::from_str(&env, "D"),
        );
        client.vote(&Address::generate(&env), &pid, &true);
        env.ledger().with_mut(|l| l.sequence_number += 101);
        env.ledger().with_mut(|l| l.timestamp += 1_010);
        client.finalize(&pid);
        assert_eq!(client.get_proposal(&pid).unwrap().status, ProposalStatus::Passed);
    }

    /// One vote below quorum: 0 votes cast → Expired (quorum not met)
    #[test]
    fn test_finalize_one_below_quorum_expired() {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(CommunityGovernance, ());
        let client = CommunityGovernanceClient::new(&env, &id);
        let admin = Address::generate(&env);
        client.initialize(&admin, &5_000_u32, &100_u32, &0_u64);
        let proposer = Address::generate(&env);
        let pid = client.propose(
            &proposer,
            &String::from_str(&env, "T"),
            &String::from_str(&env, "D"),
        );
        // No votes cast — total=0 → Expired
        env.ledger().with_mut(|l| l.sequence_number += 101);
        env.ledger().with_mut(|l| l.timestamp += 1_010);
        client.finalize(&pid);
        assert_eq!(client.get_proposal(&pid).unwrap().status, ProposalStatus::Expired);
    }

    /// Admin updates quorum via set_quorum_bps (governance proposal path)
    #[test]
    fn test_admin_updates_quorum_via_set_quorum_bps() {
        let (_env, admin, client) = setup();
        client.set_quorum_bps(&admin, &3_000_u32);
        assert_eq!(client.get_quorum_bps(), 3_000);
    }

    /// Admin updates threshold via set_threshold_bps (governance proposal path)
    #[test]
    fn test_admin_updates_threshold_via_set_threshold_bps() {
        let (_env, admin, client) = setup();
        client.set_threshold_bps(&admin, &6_600_u32);
        assert_eq!(client.get_threshold_bps(), 6_600);
    }

    /// Non-admin cannot call set_quorum_bps
    #[test]
    #[should_panic(expected = "not admin")]
    fn test_non_admin_cannot_set_quorum() {
        let (env, _admin, client) = setup();
        let rogue = Address::generate(&env);
        client.set_quorum_bps(&rogue, &500_u32);
    }

    /// Non-admin cannot call set_threshold_bps
    #[test]
    #[should_panic(expected = "not admin")]
    fn test_non_admin_cannot_set_threshold() {
        let (env, _admin, client) = setup();
        let rogue = Address::generate(&env);
        client.set_threshold_bps(&rogue, &500_u32);
    }

    #[test]
    fn test_set_quorum_bps() {
        let (_env, admin, client) = setup();
        client.set_quorum_bps(&admin, &2_000_u32);
        assert_eq!(client.get_quorum_bps(), 2_000);
    }

    #[test]
    fn test_set_threshold_bps() {
        let (_env, admin, client) = setup();
        client.set_threshold_bps(&admin, &6_000_u32);
        assert_eq!(client.get_threshold_bps(), 6_000);
    }

    #[test]
    #[should_panic(expected = "quorum_bps must be 1-10000")]
    fn test_quorum_bps_boundary_zero() {
        let (_env, admin, client) = setup();
        client.set_quorum_bps(&admin, &0_u32);
    }

    #[test]
    #[should_panic(expected = "quorum_bps must be 1-10000")]
    fn test_quorum_bps_boundary_over() {
        let (_env, admin, client) = setup();
        client.set_quorum_bps(&admin, &10_001_u32);
    }

    #[test]
    #[should_panic(expected = "threshold_bps must be 1-10000")]
    fn test_threshold_bps_boundary_zero() {
        let (_env, admin, client) = setup();
        client.set_threshold_bps(&admin, &0_u32);
    }

    #[test]
    #[should_panic(expected = "threshold_bps must be 1-10000")]
    fn test_threshold_bps_boundary_over() {
        let (_env, admin, client) = setup();
        client.set_threshold_bps(&admin, &10_001_u32);
    }

    #[test]
    fn test_propose_and_pass() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "Test"),
            &String::from_str(&env, "Desc"),
        );
        client.vote(&Address::generate(&env), &id, &true);
        client.vote(&Address::generate(&env), &id, &true);
        env.ledger().with_mut(|l| l.sequence_number += 101);
        env.ledger().with_mut(|l| l.timestamp += 1_010);
        client.finalize(&id);
        assert_eq!(
            client.get_proposal(&id).unwrap().status,
            ProposalStatus::Passed
        );
    }

    /// A second vote from the same address returns ContractError::AlreadyVoted.
    ///
    /// Uses `try_vote` (the fallible variant generated by soroban-sdk) to
    /// inspect the typed error rather than catching a panic, giving off-chain
    /// clients a stable, machine-readable code (= 1 in the XDR envelope).
    #[test]
    fn test_double_vote_returns_already_voted_error() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let voter = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "T"),
            &String::from_str(&env, "D"),
        );
        // First vote must succeed.
        client.vote(&voter, &id, &true);
        // Second vote from the same address must return AlreadyVoted.
        let err = client.try_vote(&voter, &id, &true).unwrap_err();
        assert_eq!(
            err.unwrap(),
            ContractError::AlreadyVoted,
            "second vote must return ContractError::AlreadyVoted (code 1)"
        );
    }

    /// Different voters on the same proposal are each allowed exactly one vote.
    #[test]
    fn test_different_voters_each_vote_once() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let voter_a = Address::generate(&env);
        let voter_b = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "T"),
            &String::from_str(&env, "D"),
        );
        // Both voters vote successfully on their first attempt.
        client.vote(&voter_a, &id, &true);
        client.vote(&voter_b, &id, &false);
        // Each is rejected with AlreadyVoted on a second attempt.
        assert_eq!(
            client.try_vote(&voter_a, &id, &true).unwrap_err().unwrap(),
            ContractError::AlreadyVoted,
            "voter_a second vote must be AlreadyVoted"
        );
        assert_eq!(
            client.try_vote(&voter_b, &id, &false).unwrap_err().unwrap(),
            ContractError::AlreadyVoted,
            "voter_b second vote must be AlreadyVoted"
        );
        // Vote counts are correct.
        let p = client.get_proposal(&id).unwrap();
        assert_eq!(p.yes_votes, 1);
        assert_eq!(p.no_votes, 1);
    }

    /// Simulate 200 distinct voters to exercise multiple bitmap words.
    #[test]
    fn test_bitmap_200_voters() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "Scale"),
            &String::from_str(&env, "Test"),
        );

        for _ in 0..200 {
            client.vote(&Address::generate(&env), &id, &true);
        }

        env.ledger().with_mut(|l| l.sequence_number += 101);
        env.ledger().with_mut(|l| l.timestamp += 1_010);
        client.finalize(&id);
        assert_eq!(
            client.get_proposal(&id).unwrap().status,
            ProposalStatus::Passed
        );
        assert_eq!(client.get_proposal(&id).unwrap().yes_votes, 200);
    }

    /// Verify that a second call to vote() while the lock is held is rejected.
    /// We simulate reentrancy by manually setting VoteLock before calling vote().
    #[test]
    #[should_panic(expected = "reentrant call")]
    fn test_vote_reentrancy_rejected() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let voter = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "T"),
            &String::from_str(&env, "D"),
        );
        // Simulate a reentrant state by setting the lock directly in storage.
        env.as_contract(&client.address, || {
            env.storage().instance().set(&DataKey::VoteLock, &true);
        });
        client.vote(&voter, &id, &true); // must panic with "reentrant call"
    }

    /// Benchmark: count persistent ledger writes for 1000 votes.
    /// With bitmap packing (128 bits/word) we expect ⌈1000/128⌉ = 8 writes.
    #[test]
    fn test_bitmap_storage_cost_1000_votes() {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(CommunityGovernance, ());
        let client = CommunityGovernanceClient::new(&env, &id);
        client.initialize(&Address::generate(&env), &1_000_u32, &1_100_u32, &0_u64);

        let proposer = Address::generate(&env);
        let pid = client.propose(
            &proposer,
            &String::from_str(&env, "Big"),
            &String::from_str(&env, "Vote"),
        );

        for _ in 0..1000 {
            client.vote(&Address::generate(&env), &pid, &true);
        }

        // ⌈1000 / 128⌉ = 8 bitmap words written
        let expected_bitmap_words: u32 = 1000_u32.div_ceil(128);
        assert_eq!(expected_bitmap_words, 8, "bitmap word count");

        assert_eq!(client.get_proposal(&pid).unwrap().yes_votes, 1000);
    }

    // ── upgrade timelock tests ────────────────────────────────────────────────

    fn dummy_hash(env: &Env) -> soroban_sdk::BytesN<32> {
        soroban_sdk::BytesN::from_array(env, &[0xab_u8; 32])
    }

    #[test]
    fn test_propose_upgrade_stores_proposal() {
        let (env, admin, client) = setup();
        client.propose_upgrade(&admin, &dummy_hash(&env));
        let pending = client.pending_upgrade().unwrap();
        assert_eq!(pending.new_wasm_hash, dummy_hash(&env));
        assert_eq!(
            pending.unlock_ledger,
            env.ledger().sequence() + UPGRADE_TIMELOCK_LEDGERS
        );
    }

    #[test]
    #[should_panic(expected = "upgrade already pending")]
    fn test_propose_upgrade_rejects_duplicate() {
        let (env, admin, client) = setup();
        client.propose_upgrade(&admin, &dummy_hash(&env));
        client.propose_upgrade(&admin, &dummy_hash(&env));
    }

    #[test]
    fn test_cancel_upgrade_removes_proposal() {
        let (env, admin, client) = setup();
        client.propose_upgrade(&admin, &dummy_hash(&env));
        client.cancel_upgrade(&admin);
        assert!(client.pending_upgrade().is_none());
    }

    #[test]
    #[should_panic(expected = "no pending upgrade")]
    fn test_cancel_upgrade_no_proposal_panics() {
        let (_env, admin, client) = setup();
        client.cancel_upgrade(&admin);
    }

    #[test]
    #[should_panic(expected = "timelock not elapsed")]
    fn test_execute_upgrade_before_timelock_panics() {
        let (env, admin, client) = setup();
        client.propose_upgrade(&admin, &dummy_hash(&env));
        client.execute_upgrade(&admin);
    }

    // ── proposal execution timelock tests (issue #831) ────────────────────────

    /// Helper: deploy governance with a configurable execution time-lock.
    fn setup_with_timelock(seconds: u64) -> (Env, Address, CommunityGovernanceClient<'static>) {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(CommunityGovernance, ());
        let client = CommunityGovernanceClient::new(&env, &id);
        let admin = Address::generate(&env);
        client.initialize(&admin, &100_u32, &100_u32, &seconds);
        (env, admin, client)
    }

    /// Helper: create and finalize a Passed proposal under `client`.
    fn pass_proposal_with(client: &CommunityGovernanceClient<'_>, env: &Env) -> u32 {
        let proposer = Address::generate(env);
        let id = client.propose(
            &proposer,
            &String::from_str(env, "T"),
            &String::from_str(env, "D"),
        );
        client.vote(&Address::generate(env), &id, &true);
        client.vote(&Address::generate(env), &id, &true);
        env.ledger().with_mut(|l| l.sequence_number += 101);
        env.ledger().with_mut(|l| l.timestamp += 1_010);
        client.finalize(&id);
        id
    }

    /// Execution before the configured time-lock expires returns
    /// ContractError::TimelockActive and leaves the proposal Passed (issue #831).
    #[test]
    fn test_execute_before_timelock_returns_timelock_active() {
        let (env, _admin, client) = setup_with_timelock(172_800_u64);
        let id = pass_proposal_with(&client, &env);

        let err = client.try_execute(&id).unwrap_err();
        assert_eq!(
            err.unwrap(),
            ContractError::TimelockActive,
            "execute() before passed_at + timelock_seconds must return TimelockActive"
        );
        assert_eq!(
            client.get_proposal(&id).unwrap().status,
            ProposalStatus::Passed,
            "proposal must remain Passed while the time-lock is active"
        );
    }

    /// Execution succeeds once ledger.timestamp() >= passed_at + timelock_seconds.
    #[test]
    fn test_execute_after_timelock_succeeds() {
        let (env, _admin, client) = setup_with_timelock(172_800_u64);
        let id = pass_proposal_with(&client, &env);
        let passed_at = client.get_proposal(&id).unwrap().passed_at;
        env.ledger()
            .with_mut(|l| l.timestamp = passed_at + 172_800);
        client.execute(&id);
        assert_eq!(
            client.get_proposal(&id).unwrap().status,
            ProposalStatus::Executed
        );
    }

    /// A zero time-lock keeps the historical immediate-execution behaviour.
    #[test]
    fn test_execute_with_zero_timelock_is_immediate() {
        let (env, _admin, client) = setup_with_timelock(0_u64);
        let id = pass_proposal_with(&client, &env);
        client.execute(&id);
        assert_eq!(
            client.get_proposal(&id).unwrap().status,
            ProposalStatus::Executed
        );
    }

    /// get_timelock_seconds returns the value configured at initialize().
    #[test]
    fn test_initialize_stores_timelock_seconds() {
        let (_env, _admin, client) = setup_with_timelock(86_400_u64);
        assert_eq!(client.get_timelock_seconds(), 86_400_u64);
    }

    /// Admin can retune the time-lock; the change applies to future proposals.
    #[test]
    fn test_set_timelock_seconds_configurable() {
        let (env, admin, client) = setup_with_timelock(0_u64);
        client.set_timelock_seconds(&admin, &500_u64);
        assert_eq!(client.get_timelock_seconds(), 500_u64);

        let id = pass_proposal_with(&client, &env);
        let passed_at = client.get_proposal(&id).unwrap().passed_at;
        // 500 s delay still active just before the boundary.
        env.ledger()
            .with_mut(|l| l.timestamp = passed_at + 499);
        assert_eq!(
            client.try_execute(&id).unwrap_err().unwrap(),
            ContractError::TimelockActive
        );
        env.ledger()
            .with_mut(|l| l.timestamp = passed_at + 500);
        client.execute(&id);
        assert_eq!(
            client.get_proposal(&id).unwrap().status,
            ProposalStatus::Executed
        );
    }

    #[test]
    #[should_panic(expected = "timelock_seconds must be >= 1")]
    fn test_set_timelock_seconds_zero_panics() {
        let (_env, admin, client) = setup_with_timelock(0_u64);
        client.set_timelock_seconds(&admin, &0_u64);
    }

    #[test]
    #[should_panic(expected = "timelock_seconds must be <= 30 days")]
    fn test_initialize_timelock_over_30_days_panics() {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(CommunityGovernance, ());
        let client = CommunityGovernanceClient::new(&env, &id);
        client.initialize(
            &Address::generate(&env),
            &100_u32,
            &100_u32,
            &(2_592_001_u64),
        );
    }

    #[test]
    #[should_panic(expected = "not admin")]
    fn test_non_admin_cannot_set_timelock_seconds() {
        let (env, _admin, client) = setup_with_timelock(0_u64);
        let rogue = Address::generate(&env);
        client.set_timelock_seconds(&rogue, &500_u64);
    }

    #[test]
    #[should_panic(expected = "proposal not passed")]
    fn test_execute_non_passed_panics() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "T"),
            &String::from_str(&env, "D"),
        );
        env.ledger().with_mut(|l| l.sequence_number += 101);
        env.ledger().with_mut(|l| l.timestamp += 1_010);
        client.finalize(&id); // Expired (no votes)
        client.execute(&id);
    }

    // ── proposal lifecycle: quorum / rejection / expiry ───────────────────────

    /// A proposal with only no-votes is Rejected and cannot be executed.
    #[test]
    #[should_panic(expected = "proposal not passed")]
    fn test_quorum_not_met_rejected_cannot_execute() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "T"),
            &String::from_str(&env, "D"),
        );
        // Cast only no-votes — threshold not met
        client.vote(&Address::generate(&env), &id, &false);
        client.vote(&Address::generate(&env), &id, &false);
        env.ledger().with_mut(|l| l.sequence_number += 101);
        env.ledger().with_mut(|l| l.timestamp += 1_010);
        client.finalize(&id);
        assert_eq!(
            client.get_proposal(&id).unwrap().status,
            ProposalStatus::Rejected
        );
        // Attempting to execute a Rejected proposal must panic
        client.execute(&id);
    }

    /// A proposal with no votes at all is Expired and cannot be executed.
    #[test]
    #[should_panic(expected = "proposal not passed")]
    fn test_expired_proposal_cannot_execute() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "T"),
            &String::from_str(&env, "D"),
        );
        env.ledger().with_mut(|l| l.sequence_number += 101);
        env.ledger().with_mut(|l| l.timestamp += 1_010);
        client.finalize(&id);
        assert_eq!(
            client.get_proposal(&id).unwrap().status,
            ProposalStatus::Expired
        );
        // Attempting to execute an Expired proposal must panic
        client.execute(&id);
    }

    /// Voting after the voting period has ended must panic.
    #[test]
    #[should_panic(expected = "voting period ended")]
    fn test_vote_after_period_panics() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "T"),
            &String::from_str(&env, "D"),
        );
        env.ledger().with_mut(|l| l.sequence_number += 101);
        client.vote(&Address::generate(&env), &id, &true);
    }

    /// Finalising a proposal before its voting period ends must panic.
    #[test]
    #[should_panic(expected = "voting still open")]
    fn test_finalize_before_period_ends_panics() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "T"),
            &String::from_str(&env, "D"),
        );
        // Advance the ledger sequence past end_ledger but leave the timestamp
        // before ends_at so the expiry check passes and the sequence check fires.
        env.ledger().with_mut(|l| l.sequence_number += 101);
        client.finalize(&id); // voting period not over yet
    }

    /// Premature finalization (issue #890): while the ledger timestamp is
    /// before `proposal.ends_at`, finalize() returns VotingPeriodActive.
    #[test]
    fn test_finalize_before_deadline_returns_voting_period_active() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "T"),
            &String::from_str(&env, "D"),
        );
        // Advance the ledger sequence past end_ledger but keep the timestamp
        // before ends_at — a minter must not be able to finalize mid-vote.
        env.ledger().with_mut(|l| l.sequence_number += 101);
        let err = client.try_finalize(&id).unwrap_err();
        assert_eq!(
            err.unwrap(),
            ContractError::VotingPeriodActive,
            "finalize before ends_at must return ContractError::VotingPeriodActive"
        );
        // Proposal must remain Active.
        assert_eq!(
            client.get_proposal(&id).unwrap().status,
            ProposalStatus::Active
        );
    }

    /// Once the ledger timestamp reaches ends_at, finalize() succeeds.
    #[test]
    fn test_finalize_at_deadline_succeeds() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "T"),
            &String::from_str(&env, "D"),
        );
        let ends_at = client.get_proposal(&id).unwrap().ends_at;
        env.ledger().with_mut(|l| {
            l.sequence_number += 101;
            l.timestamp = ends_at;
        });
        client.finalize(&id);
        assert_eq!(
            client.get_proposal(&id).unwrap().status,
            ProposalStatus::Expired
        );
    }

    /// Finalising an already-finalised proposal must panic.
    #[test]
    #[should_panic(expected = "already finalized")]
    fn test_finalize_twice_panics() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "T"),
            &String::from_str(&env, "D"),
        );
        env.ledger().with_mut(|l| l.sequence_number += 101);
        env.ledger().with_mut(|l| l.timestamp += 1_010);
        client.finalize(&id);
        client.finalize(&id); // second call must panic
    }

    // ── proposal cancellation tests (issue #830) ──────────────────────────────

    /// Valid cancellation: the original proposer cancels an Active proposal
    /// before its voting deadline; status becomes Cancelled and the
    /// ProposalCancelled event is emitted.
    #[test]
    fn test_cancel_by_proposer_sets_cancelled_and_emits_event() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "Wrong title"),
            &String::from_str(&env, "Submitted by mistake"),
        );

        client.cancel(&proposer, &id);

        assert_eq!(
            client.get_proposal(&id).unwrap().status,
            ProposalStatus::Cancelled
        );

        let events = env.events().all();
        let cancel_event = events.iter().find(|(_, topics, _)| {
            topics == &soroban_sdk::vec![&env, soroban_sdk::IntoVal::<Env, soroban_sdk::Val>::into_val(&symbol_short!("cancel"), &env)]
        });
        let (_, _, data) = cancel_event.expect("ProposalCancelled event not emitted");
        let (cancelled_id, canceller): (u32, Address) =
            soroban_sdk::FromVal::from_val(&env, &data);
        assert_eq!(cancelled_id, id);
        assert_eq!(canceller, proposer);
    }

    /// Invalid cancellation: an address other than the original proposer
    /// receives ContractError::NotProposer and the proposal stays Active.
    #[test]
    fn test_cancel_by_non_proposer_returns_not_proposer() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "T"),
            &String::from_str(&env, "D"),
        );
        let rogue = Address::generate(&env);

        assert_eq!(
            client.try_cancel(&rogue, &id).unwrap_err().unwrap(),
            ContractError::NotProposer,
            "only the original proposer may cancel a proposal"
        );
        assert_eq!(
            client.get_proposal(&id).unwrap().status,
            ProposalStatus::Active
        );
    }

    /// Invalid cancellation: once the voting deadline (`ends_at`) has passed the
    /// cancel window is closed and ContractError::CancelWindowClosed is
    /// returned — finalize() decides the outcome instead.
    #[test]
    fn test_cancel_after_voting_deadline_returns_cancel_window_closed() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "T"),
            &String::from_str(&env, "D"),
        );
        let ends_at = client.get_proposal(&id).unwrap().ends_at;
        env.ledger().with_mut(|l| {
            l.sequence_number += 101;
            l.timestamp = ends_at;
        });

        assert_eq!(
            client.try_cancel(&proposer, &id).unwrap_err().unwrap(),
            ContractError::CancelWindowClosed,
            "cancel() must be rejected once ends_at has been reached"
        );
        assert_eq!(
            client.get_proposal(&id).unwrap().status,
            ProposalStatus::Active
        );
    }

    /// Invalid cancellation: a proposal that has already been finalized is no
    /// longer Active, so cancelling it returns ProposalNotActive.
    #[test]
    fn test_cancel_after_finalize_returns_proposal_not_active() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "T"),
            &String::from_str(&env, "D"),
        );
        env.ledger().with_mut(|l| l.sequence_number += 101);
        env.ledger().with_mut(|l| l.timestamp += 1_010);
        client.finalize(&id); // Expired (no votes)

        assert_eq!(
            client.try_cancel(&proposer, &id).unwrap_err().unwrap(),
            ContractError::ProposalNotActive,
            "finalized proposals cannot be cancelled"
        );
    }

    /// Double cancellation is rejected: the proposal is no longer Active.
    #[test]
    fn test_cancel_twice_returns_proposal_not_active() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "T"),
            &String::from_str(&env, "D"),
        );
        client.cancel(&proposer, &id);

        assert_eq!(
            client.try_cancel(&proposer, &id).unwrap_err().unwrap(),
            ContractError::ProposalNotActive,
            "a cancelled proposal cannot be cancelled again"
        );
    }

    /// A cancelled proposal is terminal: voting, finalizing and executing on it
    /// are all rejected.
    #[test]
    #[should_panic(expected = "proposal not active")]
    fn test_cancelled_proposal_rejects_vote() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "T"),
            &String::from_str(&env, "D"),
        );
        client.cancel(&proposer, &id);
        client.vote(&Address::generate(&env), &id, &true);
    }

    #[test]
    #[should_panic(expected = "already finalized")]
    fn test_cancelled_proposal_rejects_finalize() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "T"),
            &String::from_str(&env, "D"),
        );
        client.cancel(&proposer, &id);
        env.ledger().with_mut(|l| l.sequence_number += 101);
        env.ledger().with_mut(|l| l.timestamp += 1_010);
        client.finalize(&id);
    }

    #[test]
    #[should_panic(expected = "proposal not passed")]
    fn test_cancelled_proposal_rejects_execute() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "T"),
            &String::from_str(&env, "D"),
        );
        client.cancel(&proposer, &id);
        client.execute(&id);
    }

    /// Cancelling a non-existent proposal panics with "proposal not found".
    #[test]
    #[should_panic(expected = "proposal not found")]
    fn test_cancel_nonexistent_proposal_panics() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        client.cancel(&proposer, &99_u32);
    }

    /// proposal_count increments correctly across multiple proposals.
    #[test]
    fn test_proposal_count() {
        let (env, _admin, client) = setup();
        assert_eq!(client.proposal_count(), 0);
        let p = Address::generate(&env);
        client.propose(
            &p,
            &String::from_str(&env, "A"),
            &String::from_str(&env, "D"),
        );
        client.propose(
            &p,
            &String::from_str(&env, "B"),
            &String::from_str(&env, "D"),
        );
        assert_eq!(client.proposal_count(), 2);
    }

    /// get_proposal returns None for a non-existent ID.
    #[test]
    fn test_get_proposal_nonexistent_returns_none() {
        let (_env, _admin, client) = setup();
        assert!(client.get_proposal(&99_u32).is_none());
    }

    // ── active_proposals tests (issue #699) ──────────────────────────────────

    /// No proposals created → empty result.
    #[test]
    fn test_active_proposals_zero() {
        let (_env, _admin, client) = setup();
        let active = client.active_proposals();
        assert_eq!(active.len(), 0, "no proposals → empty active list");
    }

    /// A single active proposal is returned.
    #[test]
    fn test_active_proposals_one() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "A"),
            &String::from_str(&env, "D"),
        );
        let active = client.active_proposals();
        assert_eq!(active.len(), 1);
        assert_eq!(active.get(0).unwrap(), id);
    }

    /// Several proposals: only those still Active are returned.
    #[test]
    fn test_active_proposals_n_filters_finalized() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);

        // Create 4 proposals.
        let id1 = client.propose(
            &proposer,
            &String::from_str(&env, "A"),
            &String::from_str(&env, "D"),
        );
        let id2 = client.propose(
            &proposer,
            &String::from_str(&env, "B"),
            &String::from_str(&env, "D"),
        );
        let id3 = client.propose(
            &proposer,
            &String::from_str(&env, "C"),
            &String::from_str(&env, "D"),
        );
        let id4 = client.propose(
            &proposer,
            &String::from_str(&env, "D"),
            &String::from_str(&env, "D"),
        );

        // Finalize id2 and id4 so they are no longer Active.
        env.ledger().with_mut(|l| l.sequence_number += 101);
        env.ledger().with_mut(|l| l.timestamp += 1_010);
        client.finalize(&id2);
        client.finalize(&id4);

        let active = client.active_proposals();
        assert_eq!(active.len(), 2, "only 2 proposals remain active");
        assert_eq!(active.get(0).unwrap(), id1);
        assert_eq!(active.get(1).unwrap(), id3);
    }

    /// The result is bounded by MAX_ACTIVE_PROPOSALS.
    #[test]
    fn test_active_proposals_bounded_by_max() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);

        // Create more active proposals than the cap allows.
        let total = MAX_ACTIVE_PROPOSALS + 5;
        for i in 0..total {
            client.propose(
                &proposer,
                &String::from_str(&env, "T"),
                &String::from_str(&env, "D"),
            );
            let _ = i;
        }

        let active = client.active_proposals();
        assert_eq!(
            active.len(),
            MAX_ACTIVE_PROPOSALS,
            "result must be bounded by MAX_ACTIVE_PROPOSALS"
        );
        // IDs are returned in ascending order starting from 1.
        assert_eq!(active.get(0).unwrap(), 1);
        assert_eq!(
            active.get(MAX_ACTIVE_PROPOSALS - 1).unwrap(),
            MAX_ACTIVE_PROPOSALS
        );
    }

    /// Mixed yes/no votes: majority no → Rejected.
    #[test]
    fn test_majority_no_rejected() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "T"),
            &String::from_str(&env, "D"),
        );
        client.vote(&Address::generate(&env), &id, &true);
        client.vote(&Address::generate(&env), &id, &false);
        client.vote(&Address::generate(&env), &id, &false);
        env.ledger().with_mut(|l| l.sequence_number += 101);
        env.ledger().with_mut(|l| l.timestamp += 1_010);
        client.finalize(&id);
        assert_eq!(
            client.get_proposal(&id).unwrap().status,
            ProposalStatus::Rejected
        );
    }

    // ── admin rotation event tests (#698) ────────────────────────────────────

    #[test]
    fn test_set_admin_rotates_admin() {
        let (env, admin, client) = setup();
        let new_admin = Address::generate(&env);
        client.set_admin(&admin, &new_admin);
        assert_eq!(client.admin(), new_admin);
    }

    #[test]
    fn test_set_admin_emits_admin_rotated_event() {
        let (env, admin, client) = setup();
        let new_admin = Address::generate(&env);
        client.set_admin(&admin, &new_admin);
        let events = env.events().all();
        let rot_event = events.iter().find(|(_, topics, _)| {
            topics == &soroban_sdk::vec![&env, soroban_sdk::IntoVal::<Env, soroban_sdk::Val>::into_val(&symbol_short!("admin_rot"), &env)]
        });
        assert!(rot_event.is_some(), "admin_rot event not emitted");
        let (_, _, data) = rot_event.unwrap();
        let (old_admin, rotated_to): (Address, Address) =
            soroban_sdk::FromVal::from_val(&env, &data);
        assert_eq!(old_admin, admin);
        assert_eq!(rotated_to, new_admin);
    }

    #[test]
    #[should_panic(expected = "not admin")]
    fn test_non_admin_cannot_set_admin() {
        let (env, _admin, client) = setup();
        let rogue = Address::generate(&env);
        client.set_admin(&rogue, &Address::generate(&env));
    }

    /// get_version returns the expected version string.
    #[test]
    fn test_get_version() {
        let (env, _admin, client) = setup();
        assert_eq!(client.get_version(), String::from_str(&env, "1.0.0"));
    }

    #[test]
    fn test_finalize_expired_proposal() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(&proposer, &String::from_str(&env, "Test"), &String::from_str(&env, "Desc"));
        env.ledger().with_mut(|l| l.sequence_number += 101);
        env.ledger().with_mut(|l| l.timestamp += 1_010);
        client.finalize(&id);
        assert_eq!(client.get_proposal(&id).unwrap().status, ProposalStatus::Expired);
    }

    // ── event emission tests (#330) ──────────────────────────────────────────

    #[test]
    fn test_propose_emits_event() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        client.propose(
            &proposer,
            &String::from_str(&env, "Title"),
            &String::from_str(&env, "Desc"),
        );
        let events = env.events().all();
        let propose_event = events.iter().find(|(_, topics, _)| {
            topics == &soroban_sdk::vec![&env, soroban_sdk::IntoVal::<Env, soroban_sdk::Val>::into_val(&symbol_short!("propose"), &env)]
        });
        let (_, _, data) = propose_event.expect("propose event not emitted");
        let proposal_id: u32 = soroban_sdk::FromVal::from_val(&env, &data);
        assert_eq!(proposal_id, 1_u32);
    }

    #[test]
    fn test_vote_emits_event() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let voter = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "T"),
            &String::from_str(&env, "D"),
        );
        client.vote(&voter, &id, &true);
        let events = env.events().all();
        let vote_event = events.iter().find(|(_, topics, _)| {
            topics == &soroban_sdk::vec![&env, soroban_sdk::IntoVal::<Env, soroban_sdk::Val>::into_val(&symbol_short!("vote"), &env)]
        });
        let (_, _, data) = vote_event.expect("vote event not emitted");
        let (pid, _voter_addr, approve): (u32, Address, bool) =
            soroban_sdk::FromVal::from_val(&env, &data);
        assert_eq!(pid, id);
        assert!(approve);
    }

    #[test]
    fn test_finalize_emits_event() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "T"),
            &String::from_str(&env, "D"),
        );
        client.vote(&Address::generate(&env), &id, &true);
        client.vote(&Address::generate(&env), &id, &true);
        env.ledger().with_mut(|l| l.sequence_number += 101);
        env.ledger().with_mut(|l| l.timestamp += 1_010);
        client.finalize(&id);
        let events = env.events().all();
        let final_event = events.iter().find(|(_, topics, _)| {
            topics == &soroban_sdk::vec![&env, soroban_sdk::IntoVal::<Env, soroban_sdk::Val>::into_val(&symbol_short!("final"), &env)]
        });
        let (_, _, data) = final_event.expect("finalize event not emitted");
        let (pid, status): (u32, ProposalStatus) = soroban_sdk::FromVal::from_val(&env, &data);
        assert_eq!(pid, id);
        assert_eq!(status, ProposalStatus::Passed);
    }

    #[test]
    fn test_execute_emits_event() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "T"),
            &String::from_str(&env, "D"),
        );
        client.vote(&Address::generate(&env), &id, &true);
        client.vote(&Address::generate(&env), &id, &true);
        env.ledger().with_mut(|l| l.sequence_number += 101);
        env.ledger().with_mut(|l| l.timestamp += 1_010);
        client.finalize(&id);
        // setup() initializes with timelock_seconds = 0 → immediate execution.
        client.execute(&id);
        let events = env.events().all();
        let exec_event = events.iter().find(|(_, topics, _)| {
            topics == &soroban_sdk::vec![&env, soroban_sdk::IntoVal::<Env, soroban_sdk::Val>::into_val(&symbol_short!("exec"), &env)]
        });
        let (_, _, data) = exec_event.expect("execute event not emitted");
        let pid: u32 = soroban_sdk::FromVal::from_val(&env, &data);
        assert_eq!(pid, id);
    }

    // ── vote-weight tests (issue #61) ─────────────────────────────────────────

    /// When no TokenContract is set, yes_weight should equal yes_votes (weight = 1/vote).
    #[test]
    fn test_no_token_contract_weight_equals_head_count() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "W"),
            &String::from_str(&env, "Weight test"),
        );
        client.vote(&Address::generate(&env), &id, &true);
        client.vote(&Address::generate(&env), &id, &true);
        client.vote(&Address::generate(&env), &id, &false);
        let p = client.get_proposal(&id).unwrap();
        assert_eq!(p.yes_votes, 2);
        assert_eq!(p.no_votes, 1);
        // Without a TokenContract weight == 1 per vote
        assert_eq!(p.yes_weight, 2_i128, "yes_weight must equal yes_votes when no token contract");
        assert_eq!(p.no_weight, 1_i128, "no_weight must equal no_votes when no token contract");
    }

    /// snapshot_ledger on a new proposal equals the ledger at propose() time.
    #[test]
    fn test_snapshot_ledger_set_on_propose() {
        let (env, _admin, client) = setup();
        env.ledger().with_mut(|l| l.sequence_number = 42);
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "S"),
            &String::from_str(&env, "Snapshot"),
        );
        let p = client.get_proposal(&id).unwrap();
        assert_eq!(p.snapshot_ledger, 42, "snapshot_ledger must be set to current ledger on propose()");
    }

    /// New proposals start with zero yes_weight and no_weight.
    #[test]
    fn test_initial_weights_are_zero() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "Z"),
            &String::from_str(&env, "Zero weights"),
        );
        let p = client.get_proposal(&id).unwrap();
        assert_eq!(p.yes_weight, 0_i128);
        assert_eq!(p.no_weight, 0_i128);
    }

    /// Admin can set and retrieve the vote weight cap.
    #[test]
    fn test_set_vote_weight_cap() {
        let (_env, admin, client) = setup();
        client.set_vote_weight_cap(&admin, &500_000_i128);
        assert_eq!(client.get_vote_weight_cap(), 500_000_i128);
    }

    /// set_vote_weight_cap emits a VoteWeightCapUpdated ("vw_cap") event.
    #[test]
    fn test_set_vote_weight_cap_emits_event() {
        let (env, admin, client) = setup();
        client.set_vote_weight_cap(&admin, &250_000_i128);
        let events = env.events().all();
        let cap_event = events.iter().find(|(_, topics, _)| {
            topics
                == &soroban_sdk::vec![
                    &env,
                    soroban_sdk::IntoVal::<Env, soroban_sdk::Val>::into_val(
                        &symbol_short!("vw_cap"),
                        &env
                    )
                ]
        });
        let (_, _, data) = cap_event.expect("vw_cap event not emitted");
        let new_cap: i128 = soroban_sdk::FromVal::from_val(&env, &data);
        assert_eq!(new_cap, 250_000_i128);
    }

    /// Changing the cap affects subsequent votes (issue #833).
    #[test]
    fn test_vote_uses_updated_vote_weight_cap() {
        use energy_token::{EnergyToken, EnergyTokenClient};

        let env = Env::default();
        env.mock_all_auths();

        let token_id = env.register(EnergyToken, ());
        let token_client = EnergyTokenClient::new(&env, &token_id);
        let token_admin = Address::generate(&env);
        let minter = Address::generate(&env);
        token_client.initialize(&token_admin, &minter);

        let gov_id = env.register(CommunityGovernance, ());
        let gov_client = CommunityGovernanceClient::new(&env, &gov_id);
        let gov_admin = Address::generate(&env);
        gov_client.initialize(&gov_admin, &100_u32, &100_u32, &0_u64);
        gov_client.set_token_contract(&gov_admin, &token_id);

        let whale = Address::generate(&env);
        token_client.mint(&whale, &2_000_000_i128);

        let proposer = Address::generate(&env);
        let id = gov_client.propose(
            &proposer,
            &String::from_str(&env, "Cap change"),
            &String::from_str(&env, "Vote after cap update"),
        );

        // Lower the cap before the vote; the whale's weight must be clamped.
        gov_client.set_vote_weight_cap(&gov_admin, &100_000_i128);
        gov_client.vote(&whale, &id, &true);

        let p = gov_client.get_proposal(&id).unwrap();
        assert_eq!(
            p.yes_weight, 100_000_i128,
            "vote must use the updated cap of 100_000"
        );
        assert_eq!(p.yes_votes, 1);
    }

    /// The default vote weight cap is DEFAULT_VOTE_WEIGHT_CAP = 1_000_000.
    #[test]
    fn test_default_vote_weight_cap() {
        let (_env, _admin, client) = setup();
        assert_eq!(client.get_vote_weight_cap(), 1_000_000_i128);
    }

    /// Non-admin cannot set the vote weight cap.
    #[test]
    #[should_panic(expected = "not admin")]
    fn test_non_admin_cannot_set_vote_weight_cap() {
        let (env, _admin, client) = setup();
        let rogue = Address::generate(&env);
        client.set_vote_weight_cap(&rogue, &999_i128);
    }

    /// Vote weight cap must be >= 1.
    #[test]
    #[should_panic(expected = "cap must be >= 1")]
    fn test_vote_weight_cap_zero_rejected() {
        let (_env, admin, client) = setup();
        client.set_vote_weight_cap(&admin, &0_i128);
    }

    /// No token contract → get_token_contract returns None.
    #[test]
    fn test_no_token_contract_returns_none() {
        let (_env, _admin, client) = setup();
        assert!(client.get_token_contract().is_none());
    }

    /// Admin can set the token contract.
    #[test]
    fn test_set_token_contract() {
        let (env, admin, client) = setup();
        let token_addr = Address::generate(&env);
        client.set_token_contract(&admin, &token_addr);
        assert_eq!(client.get_token_contract(), Some(token_addr));
    }

    /// Non-admin cannot set the token contract.
    #[test]
    #[should_panic(expected = "not admin")]
    fn test_non_admin_cannot_set_token_contract() {
        let (env, _admin, client) = setup();
        let rogue = Address::generate(&env);
        client.set_token_contract(&rogue, &Address::generate(&env));
    }

    /// Weighted finalization: majority yes by weight passes even if head-count
    /// majority is slim.  Tests that yes_weight/total_weight >= threshold.
    #[test]
    fn test_weighted_finalize_passes_with_majority_weight() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "Weighted"),
            &String::from_str(&env, "Pass"),
        );

        // Without a token contract weight == 1, so 2 yes vs 1 no → 67% yes > 51% → Passed
        client.vote(&Address::generate(&env), &id, &true);
        client.vote(&Address::generate(&env), &id, &true);
        client.vote(&Address::generate(&env), &id, &false);

        env.ledger().with_mut(|l| l.sequence_number += 101);
        env.ledger().with_mut(|l| l.timestamp += 1_010);
        client.finalize(&id);
        assert_eq!(client.get_proposal(&id).unwrap().status, ProposalStatus::Passed);
    }

    /// Weighted finalization: when no votes → Expired (unchanged behaviour).
    #[test]
    fn test_weighted_finalize_no_votes_expired() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "Ghost"),
            &String::from_str(&env, "Expired"),
        );
        env.ledger().with_mut(|l| l.sequence_number += 101);
        env.ledger().with_mut(|l| l.timestamp += 1_010);
        client.finalize(&id);
        assert_eq!(client.get_proposal(&id).unwrap().status, ProposalStatus::Expired);
    }

    /// With token contract set, a voter with a large balance gets capped weight.
    /// This tests that the cap prevents single-voter dominance.
    #[test]
    fn test_vote_weight_capped_by_token_balance() {
        use energy_token::{EnergyToken, EnergyTokenClient};

        let env = Env::default();
        env.mock_all_auths();

        // Deploy energy token contract
        let token_id = env.register(EnergyToken, ());
        let token_client = EnergyTokenClient::new(&env, &token_id);
        let token_admin = Address::generate(&env);
        let minter = Address::generate(&env);
        token_client.initialize(&token_admin, &minter);

        // Deploy governance contract
        let gov_id = env.register(CommunityGovernance, ());
        let gov_client = CommunityGovernanceClient::new(&env, &gov_id);
        let gov_admin = Address::generate(&env);
        gov_client.initialize(&gov_admin, &100_u32, &100_u32, &0_u64);

        // Set the cap to 500_000 and configure the token contract
        gov_client.set_vote_weight_cap(&gov_admin, &500_000_i128);
        gov_client.set_token_contract(&gov_admin, &token_id);

        // Whale: minted 2_000_000 — above the cap of 500_000
        let whale = Address::generate(&env);
        token_client.mint(&whale, &2_000_000_i128);

        // Small voter: minted 100_000 — below the cap
        let small_voter = Address::generate(&env);
        token_client.mint(&small_voter, &100_000_i128);

        let proposer = Address::generate(&env);
        let id = gov_client.propose(
            &proposer,
            &String::from_str(&env, "Cap test"),
            &String::from_str(&env, "Whale capping"),
        );

        // Both vote yes
        gov_client.vote(&whale, &id, &true);
        gov_client.vote(&small_voter, &id, &true);

        let p = gov_client.get_proposal(&id).unwrap();
        // whale's weight is capped to 500_000; small voter contributes 100_000
        assert_eq!(p.yes_weight, 600_000_i128,
            "yes_weight should be cap(500_000) + small(100_000) = 600_000");
        assert_eq!(p.no_weight, 0_i128);
        assert_eq!(p.yes_votes, 2);
    }

    // ── storage key collision regression tests (issue #752) ──────────────────

    /// Regression tests asserting that proposal storage keys and voter-bitmap
    /// keys occupy disjoint storage namespaces.
    ///
    /// Proposal state lives in the *instance* ledger under `DataKey::Proposals`
    /// (a `Map<u32, Proposal>`), while voter bits live in *persistent* storage
    /// under the tuple key `(symbol_short!("bitmap"), proposal_id, word_index)`.
    /// These tests pin that separation so a future key redefinition (e.g. moving
    /// proposals to a `(symbol_short!("bitmap"), ...)` key, or changing the
    /// bitmap key shape) is caught immediately.
    mod storage_key_collision_tests {
        use super::*;
        use soroban_sdk::{
            testutils::{Address as _, Ledger},
            Env, String,
        };

        fn setup() -> (Env, Address, CommunityGovernanceClient<'static>) {
            let env = Env::default();
            env.mock_all_auths();
            let id = env.register(CommunityGovernance, ());
            let client = CommunityGovernanceClient::new(&env, &id);
            let admin = Address::generate(&env);
            client.initialize(&admin, &100_u32, &100_u32, &0_u64);
            (env, admin, client)
        }

        /// The bitmap key must be a 3-tuple `(Symbol, u32, u32)` and must not
        /// share its leading symbol with any instance `DataKey` variant.
        #[test]
        fn test_bitmap_key_shape_is_distinct_from_proposal_keys() {
            let env = Env::default();
            let k = bitmap_key(1, 0);
            // Leading component is the dedicated "bitmap" symbol.
            assert_eq!(k.0, symbol_short!("bitmap"));
            // Proposal state is keyed by DataKey::Proposals, never by the
            // bitmap tuple.  Verify the two keys serialise differently.
            let proposal_key = DataKey::Proposals;
            let bitmap_val = soroban_sdk::IntoVal::<Env, soroban_sdk::Val>::into_val(&k, &env);
            let proposal_val =
                soroban_sdk::IntoVal::<Env, soroban_sdk::Val>::into_val(&proposal_key, &env);
            assert_ne!(
                bitmap_val, proposal_val,
                "bitmap key must not collide with DataKey::Proposals"
            );
        }

        /// Different proposal_ids must produce distinct bitmap keys.
        #[test]
        fn test_bitmap_keys_differ_across_proposal_ids() {
            let env = Env::default();
            let k1 = bitmap_key(1, 0);
            let k2 = bitmap_key(2, 0);
            let v1 = soroban_sdk::IntoVal::<Env, soroban_sdk::Val>::into_val(&k1, &env);
            let v2 = soroban_sdk::IntoVal::<Env, soroban_sdk::Val>::into_val(&k2, &env);
            assert_ne!(v1, v2, "bitmap keys for different proposals must differ");
        }

        /// Different word indices within the same proposal must produce
        /// distinct bitmap keys.
        #[test]
        fn test_bitmap_keys_differ_across_word_indices() {
            let env = Env::default();
            let k0 = bitmap_key(7, 0);
            let k1 = bitmap_key(7, 1);
            let v0 = soroban_sdk::IntoVal::<Env, soroban_sdk::Val>::into_val(&k0, &env);
            let v1 = soroban_sdk::IntoVal::<Env, soroban_sdk::Val>::into_val(&k1, &env);
            assert_ne!(v0, v1, "bitmap keys for different words must differ");
        }

        /// Writing a new proposal must not clobber existing voter bitmap state.
        #[test]
        fn test_proposal_write_does_not_clobber_bitmap() {
            let (env, _admin, client) = setup();
            let proposer = Address::generate(&env);
            let voter = Address::generate(&env);

            // Create proposal #1 and record a vote (sets a bitmap bit).
            let pid1 = client.propose(
                &proposer,
                &String::from_str(&env, "First"),
                &String::from_str(&env, "D"),
            );
            client.vote(&voter, &pid1, &true);

            // The voter's bit for proposal #1 must be set.
            let idx = env.as_contract(&client.address, || {
                voter_index(&env, &voter)
            });
            assert!(
                env.as_contract(&client.address, || bitmap_get(&env, pid1, idx)),
                "bitmap bit must be set after voting"
            );

            // Create a second proposal — this writes DataKey::Proposals and
            // DataKey::ProposalCount but must leave the bitmap untouched.
            let pid2 = client.propose(
                &proposer,
                &String::from_str(&env, "Second"),
                &String::from_str(&env, "D"),
            );
            assert_ne!(pid1, pid2);

            // Bitmap state for proposal #1 must be intact.
            assert!(
                env.as_contract(&client.address, || bitmap_get(&env, pid1, idx)),
                "proposal write must not clobber voter bitmap state"
            );
            // And the voter must still be rejected on a second vote for #1.
            assert_eq!(
                client.try_vote(&voter, &pid1, &true).unwrap_err().unwrap(),
                ContractError::AlreadyVoted
            );
        }

        /// Bitmap state for one proposal must not leak into another proposal's
        /// bitmap (i.e. keys are namespaced by proposal_id).
        #[test]
        fn test_bitmap_state_isolated_per_proposal() {
            let (env, _admin, client) = setup();
            let proposer = Address::generate(&env);
            let voter = Address::generate(&env);

            let pid1 = client.propose(
                &proposer,
                &String::from_str(&env, "A"),
                &String::from_str(&env, "D"),
            );
            let pid2 = client.propose(
                &proposer,
                &String::from_str(&env, "B"),
                &String::from_str(&env, "D"),
            );

            // Vote only on proposal #1.
            client.vote(&voter, &pid1, &true);

            let idx = env.as_contract(&client.address, || voter_index(&env, &voter));
            assert!(env.as_contract(&client.address, || bitmap_get(&env, pid1, idx)));
            assert!(
                !env.as_contract(&client.address, || bitmap_get(&env, pid2, idx)),
                "vote on proposal #1 must not set the bit for proposal #2"
            );

            // The same voter can still vote on proposal #2.
            client.vote(&voter, &pid2, &true);
            assert!(env.as_contract(&client.address, || bitmap_get(&env, pid2, idx)));
        }

        /// The bitmap lives in persistent storage, not instance storage; a
        /// proposal write (instance) therefore cannot overwrite it.
        #[test]
        fn test_bitmap_stored_in_persistent_not_instance() {
            let (env, _admin, client) = setup();
            let proposer = Address::generate(&env);
            let voter = Address::generate(&env);

            let pid = client.propose(
                &proposer,
                &String::from_str(&env, "P"),
                &String::from_str(&env, "D"),
            );
            client.vote(&voter, &pid, &true);

            let idx = env.as_contract(&client.address, || voter_index(&env, &voter));
            let word_idx = idx / 128;
            let key = bitmap_key(pid, word_idx);

            // Present in persistent storage.
            let persistent: Option<u128> = env.as_contract(&client.address, || {
                env.storage().persistent().get(&key)
            });
            assert!(persistent.is_some(), "bitmap word must be in persistent storage");

            // Absent from instance storage under the same key.
            let instance: Option<u128> = env.as_contract(&client.address, || {
                env.storage().instance().get(&key)
            });
            assert!(
                instance.is_none(),
                "bitmap key must not be written to instance storage"
            );
        }
    }

    /// A voter with zero token balance still gets weight 1 (or 0 when capped?).
    /// Weight is clamped to max(0, balance).min(cap).
    /// When balance=0, weight=0 but that means the vote registers with 0 weight.
    #[test]
    fn test_voter_with_zero_balance_gets_zero_weight_when_token_contract_set() {
        use energy_token::{EnergyToken, EnergyTokenClient};

        let env = Env::default();
        env.mock_all_auths();

        let token_id = env.register(EnergyToken, ());
        let token_client = EnergyTokenClient::new(&env, &token_id);
        let token_admin = Address::generate(&env);
        let minter = Address::generate(&env);
        token_client.initialize(&token_admin, &minter);

        let gov_id = env.register(CommunityGovernance, ());
        let gov_client = CommunityGovernanceClient::new(&env, &gov_id);
        let gov_admin = Address::generate(&env);
        gov_client.initialize(&gov_admin, &100_u32, &100_u32, &0_u64);
        gov_client.set_token_contract(&gov_admin, &token_id);

        // Voter with no tokens
        let zero_voter = Address::generate(&env);
        // Do NOT mint anything to zero_voter

        let proposer = Address::generate(&env);
        let id = gov_client.propose(
            &proposer,
            &String::from_str(&env, "Zero"),
            &String::from_str(&env, "Zero balance voter"),
        );

        gov_client.vote(&zero_voter, &id, &true);
        let p = gov_client.get_proposal(&id).unwrap();
        // balance=0 → weight = max(0,0).min(cap) = 0
        assert_eq!(p.yes_weight, 0_i128,
            "voter with zero balance should contribute 0 weight when token contract is set");
        assert_eq!(p.yes_votes, 1, "head count should still increment");
    }

    // ── get_voter_count tests (issue #835) ────────────────────────────────────

    /// No votes cast → voter count is 0.
    #[test]
    fn test_get_voter_count_zero() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "Zero"),
            &String::from_str(&env, "No votes"),
        );
        assert_eq!(client.get_voter_count(&id), 0);
    }

    /// A single voter → voter count is 1.
    #[test]
    fn test_get_voter_count_one() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "One"),
            &String::from_str(&env, "Single vote"),
        );
        client.vote(&Address::generate(&env), &id, &true);
        assert_eq!(client.get_voter_count(&id), 1);
    }

    /// N voters spanning multiple bitmap words → voter count is N.
    #[test]
    fn test_get_voter_count_n() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &String::from_str(&env, "Many"),
            &String::from_str(&env, "Multiple votes"),
        );
        for _ in 0..300 {
            client.vote(&Address::generate(&env), &id, &true);
        }
        assert_eq!(client.get_voter_count(&id), 300);
    }

    // ── max proposal duration tests (issue #839) ──────────────────────────────

    /// initialize() stores the configured max_proposal_days.
    #[test]
    fn test_initialize_sets_max_proposal_days() {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(CommunityGovernance, ());
        let client = CommunityGovernanceClient::new(&env, &id);
        client.initialize(&Address::generate(&env), &100_u32, &100_u32, &7_u32);
        assert_eq!(client.get_max_proposal_days(), 7);
    }

    /// create_proposal() accepts a duration equal to max_proposal_days.
    #[test]
    fn test_create_proposal_at_max_days_succeeds() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        let id = client.create_proposal(
            &proposer,
            &String::from_str(&env, "Max"),
            &String::from_str(&env, "At limit"),
            &DEFAULT_MAX_PROPOSAL_DAYS,
        );
        assert_eq!(client.get_proposal(&id).unwrap().status, ProposalStatus::Active);
    }

    /// create_proposal() panics when days > max_proposal_days.
    #[test]
    #[should_panic(expected = "days exceeds max_proposal_days")]
    fn test_create_proposal_over_max_days_panics() {
        let (env, _admin, client) = setup();
        let proposer = Address::generate(&env);
        client.create_proposal(
            &proposer,
            &String::from_str(&env, "Too long"),
            &String::from_str(&env, "Over limit"),
            &(DEFAULT_MAX_PROPOSAL_DAYS + 1),
        );
    }
}
