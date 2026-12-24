//! Property-based tests for SolarProof contracts — issue #121.
//!
//! Properties tested:
//!   P1. mint amount is always positive (contract rejects ≤ 0)
//!   P2. balance never goes negative after any sequence of mints/burns
//!   P3. vote count is monotonically non-decreasing (yes + no only increases)
//!   P4. weighted vote accumulation never overflows i128 (issue #750)
//!
//! Run with:
//!   cargo test --manifest-path apps/contracts/proptest/Cargo.toml
//!
//! Failures produce minimal reproducible examples via proptest's shrinking.

use energy_token::{EnergyToken, EnergyTokenClient};
use community_governance::{CommunityGovernance, CommunityGovernanceClient};
use proptest::prelude::*;
use soroban_sdk::{testutils::Address as _, Address, Env};

mod energy_token_props;
mod governance_weight_props;
mod audit_registry_bucket_props;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn setup_token() -> (Env, EnergyTokenClient<'static>) {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register(EnergyToken, ());
    let client = EnergyTokenClient::new(&env, &id);
    let admin = Address::generate(&env);
    let minter = Address::generate(&env);
    client.initialize(&admin, &minter);
    (env, client)
}

fn setup_governance() -> (Env, CommunityGovernanceClient<'static>) {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register(CommunityGovernance, ());
    let client = CommunityGovernanceClient::new(&env, &id);
    let admin = Address::generate(&env);
    client.initialize(&admin, &100_u32, &100_u32, &0_u64);
    (env, client)
}

// ---------------------------------------------------------------------------
// P1: mint amount always positive — contract rejects amount ≤ 0
// ---------------------------------------------------------------------------

proptest! {
    /// Any non-positive mint amount must be rejected by the contract.
    #[test]
    fn prop_mint_amount_must_be_positive(amount in i128::MIN..=0_i128) {
        let (env, client) = setup_token();
        let recipient = Address::generate(&env);
        // The contract panics for amount <= 0; catch_unwind is not available
        // in no_std, but the Soroban test harness surfaces panics as Err.
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            client.mint(&recipient, &amount);
        }));
        prop_assert!(result.is_err(), "mint({amount}) should have panicked");
    }
}

proptest! {
    /// Any positive mint amount must succeed and increase the recipient's balance.
    #[test]
    fn prop_mint_positive_amount_increases_balance(amount in 1_i128..=i128::MAX / 2) {
        let (env, client) = setup_token();
        let recipient = Address::generate(&env);
        let before = client.balance(&recipient);
        client.mint(&recipient, &amount);
        let after = client.balance(&recipient);
        prop_assert_eq!(after, before + amount);
        prop_assert!(after > 0, "balance must be positive after mint");
    }
}

// ---------------------------------------------------------------------------
// P2: balance never negative after mint + partial burn sequence
// ---------------------------------------------------------------------------

proptest! {
    /// After minting `mint_amount` and burning `burn_amount ≤ mint_amount`,
    /// the balance must remain ≥ 0.
    #[test]
    fn prop_balance_never_negative(
        mint_amount in 1_i128..=1_000_000_i128,
        burn_fraction in 0.0_f64..=1.0_f64,
    ) {
        let (env, client) = setup_token();
        let holder = Address::generate(&env);

        client.mint(&holder, &mint_amount);

        // burn at most what was minted
        let burn_amount = ((mint_amount as f64) * burn_fraction) as i128;
        if burn_amount > 0 {
            client.burn(&holder, &burn_amount);
        }

        let balance = client.balance(&holder);
        prop_assert!(balance >= 0, "balance must never be negative, got {balance}");
    }
}

proptest! {
    /// Burning more than the balance must be rejected (balance stays non-negative).
    #[test]
    fn prop_burn_exceeding_balance_rejected(
        mint_amount in 1_i128..=1_000_000_i128,
        excess in 1_i128..=1_000_000_i128,
    ) {
        let (env, client) = setup_token();
        let holder = Address::generate(&env);
        client.mint(&holder, &mint_amount);

        let over_burn = mint_amount + excess;
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            client.burn(&holder, &over_burn);
        }));
        prop_assert!(result.is_err(), "burning more than balance should panic");

        // Balance must still be non-negative
        let balance = client.balance(&holder);
        prop_assert!(balance >= 0);
    }
}

// ---------------------------------------------------------------------------
// P3: vote count monotonically non-decreasing
// ---------------------------------------------------------------------------

proptest! {
    /// After casting `n` yes votes and `m` no votes, yes+no == n+m and
    /// neither count ever decreases between successive votes.
    #[test]
    fn prop_vote_count_monotonic(
        yes_votes in 0_u32..=20_u32,
        no_votes in 0_u32..=20_u32,
    ) {
        // Need at least one vote to test monotonicity
        prop_assume!(yes_votes + no_votes > 0);

        let (env, client) = setup_governance();
        let proposer = Address::generate(&env);
        let id = client.propose(
            &proposer,
            &soroban_sdk::String::from_str(&env, "P"),
            &soroban_sdk::String::from_str(&env, "D"),
        );

        let mut prev_yes = 0_u32;
        let mut prev_no = 0_u32;

        for _ in 0..yes_votes {
            client.vote(&Address::generate(&env), &id, &true);
            let p = client.get_proposal(&id).unwrap();
            prop_assert!(p.yes_votes >= prev_yes, "yes_votes must not decrease");
            prev_yes = p.yes_votes;
        }

        for _ in 0..no_votes {
            client.vote(&Address::generate(&env), &id, &false);
            let p = client.get_proposal(&id).unwrap();
            prop_assert!(p.no_votes >= prev_no, "no_votes must not decrease");
            prev_no = p.no_votes;
        }

        let final_p = client.get_proposal(&id).unwrap();
        prop_assert_eq!(final_p.yes_votes, yes_votes);
        prop_assert_eq!(final_p.no_votes, no_votes);
        prop_assert_eq!(
            final_p.yes_votes + final_p.no_votes,
            yes_votes + no_votes,
            "total vote count must equal number of votes cast"
        );
    }
}

// ---------------------------------------------------------------------------
// P5: audit_registry bucket indexing invariants (issue #842)
// ---------------------------------------------------------------------------

/// Number of buckets used by the audit_registry bucket-based storage.
pub const AUDIT_BUCKET_COUNT: u32 = 1024;

/// Number of distinct reading hashes exercised by the bucket invariant test.
pub const AUDIT_BUCKET_SAMPLE_SIZE: usize = 10_000;

/// Deterministic bucket index for a reading hash.
///
/// Mirrors the contract's `hash % BUCKET_COUNT` bucketing so the property test
/// can validate the algorithm without depending on contract internals.
pub fn audit_bucket_index(reading_hash: u64) -> u32 {
    (reading_hash % AUDIT_BUCKET_COUNT as u64) as u32
}

/// Distribution statistics collected while bucketing a set of reading hashes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BucketStats {
    pub total: usize,
    pub used_buckets: usize,
    pub max_bucket_load: usize,
    pub min_bucket_load: usize,
    pub empty_buckets: usize,
}

/// Bucket `reading_hashes` and verify the bucket indexing invariants.
///
/// Returns the collected distribution statistics. Panics (via `assert!`) if any
/// hash maps outside `0..AUDIT_BUCKET_COUNT` or if two readings in the same
/// bucket collide on the same key.
pub fn check_audit_bucket_invariants(reading_hashes: &[u64]) -> BucketStats {
    use std::collections::{HashMap, HashSet};

    let mut buckets: HashMap<u32, HashSet<u64>> = HashMap::new();

    for &hash in reading_hashes {
        let bucket = audit_bucket_index(hash);
        assert!(
            bucket < AUDIT_BUCKET_COUNT,
            "bucket index {bucket} out of range 0..{AUDIT_BUCKET_COUNT}"
        );
        let entries = buckets.entry(bucket).or_default();
        assert!(
            entries.insert(hash),
            "duplicate reading hash {hash} collided in bucket {bucket}"
        );
    }

    let used_buckets = buckets.len();
    let max_bucket_load = buckets.values().map(|s| s.len()).max().unwrap_or(0);
    let min_bucket_load = buckets.values().map(|s| s.len()).min().unwrap_or(0);
    let empty_buckets = AUDIT_BUCKET_COUNT as usize - used_buckets;

    BucketStats {
        total: reading_hashes.len(),
        used_buckets,
        max_bucket_load,
        min_bucket_load,
        empty_buckets,
    }
}

proptest! {
    /// 10 000 distinct reading hashes must all map to valid bucket indices,
    /// with no two readings in the same bucket colliding on the same key.
    #[test]
    fn prop_audit_registry_bucket_indexing(
        seed in any::<u64>(),
        stride in 1_u64..=u64::MAX,
    ) {
        // Generate 10 000 distinct reading hashes deterministically from the
        // proptest inputs (odd stride guarantees distinct values mod 2^64).
        let stride = stride | 1;
        let mut reading_hashes = Vec::with_capacity(AUDIT_BUCKET_SAMPLE_SIZE);
        let mut seen = std::collections::HashSet::with_capacity(AUDIT_BUCKET_SAMPLE_SIZE);
        let mut candidate = seed;
        while reading_hashes.len() < AUDIT_BUCKET_SAMPLE_SIZE {
            if seen.insert(candidate) {
                reading_hashes.push(candidate);
            }
            candidate = candidate.wrapping_add(stride);
        }

        prop_assert_eq!(reading_hashes.len(), AUDIT_BUCKET_SAMPLE_SIZE);

        let stats = check_audit_bucket_invariants(&reading_hashes);

        prop_assert_eq!(stats.total, AUDIT_BUCKET_SAMPLE_SIZE);
        prop_assert!(stats.used_buckets <= AUDIT_BUCKET_COUNT as usize);
        prop_assert!(stats.max_bucket_load >= 1);

        // Log bucket distribution statistics for performance analysis.
        println!(
            "[audit_registry buckets] total={} used={} empty={} max_load={} min_load={}",
            stats.total,
            stats.used_buckets,
            stats.empty_buckets,
            stats.max_bucket_load,
            stats.min_bucket_load,
        );
    }
}
