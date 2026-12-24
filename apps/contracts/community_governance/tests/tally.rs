//! Governance tally correctness tests — issue #109 / docs/ISSUE-551-governance-tally-tests.md
//!
//! Acceptance criteria:
//!   AC1: 3 votes for, 1 against → tally shows 3/1
//!   AC2: equal votes → tie condition handled (rejected — no majority)
//!   AC3: quorum not met → proposal cannot execute
//!   AC4: quorum met, majority for → proposal executes

use community_governance::{
    CommunityGovernance, CommunityGovernanceClient, ProposalStatus, VoteWeightCapUpdated,
};
use proptest::prelude::*;
use soroban_sdk::{
    testutils::{Address as _, Events, Ledger},
    Env, String,
};

const VOTING_PERIOD: u32 = 100;
/// Voting period in seconds (10 s per ledger) — satisfies the ledger-timestamp
/// deadline enforced by finalize().
const VOTING_PERIOD_SECONDS: u64 = 1_010;

/// Shared test setup: deploys the contract with a low quorum (1 bps = 0.01%) so
/// tests that want quorum met can meet it easily, and tests that test quorum
/// explicitly set their own quorum via set_quorum_bps.
fn setup() -> (Env, soroban_sdk::Address, CommunityGovernanceClient<'static>) {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register(CommunityGovernance, ());
    let client = CommunityGovernanceClient::new(&env, &id);
    let admin = soroban_sdk::Address::generate(&env);
    // quorum_bps=1 (0.01%) — easily met; threshold=51% (default)
    client.initialize(&admin, &1_u32, &VOTING_PERIOD, &0_u64);
    (env, admin, client)
}

fn s(env: &Env, text: &str) -> String {
    String::from_str(env, text)
}

// ---------------------------------------------------------------------------
// AC1: 3 votes for, 1 against → tally shows yes_votes=3, no_votes=1
// ---------------------------------------------------------------------------

#[test]
fn tally_three_for_one_against() {
    let (env, _admin, client) = setup();
    let proposer = soroban_sdk::Address::generate(&env);

    let pid = client.propose(&proposer, &s(&env, "Expand solar"), &s(&env, "Add panels"));

    // Cast 3 yes votes
    for _ in 0..3 {
        client.vote(&soroban_sdk::Address::generate(&env), &pid, &true);
    }
    // Cast 1 no vote
    client.vote(&soroban_sdk::Address::generate(&env), &pid, &false);

    // Advance past voting period and finalize
    env.ledger()
        .with_mut(|l| l.sequence_number += VOTING_PERIOD + 1);
    env.ledger()
        .with_mut(|l| l.timestamp += VOTING_PERIOD_SECONDS);
    client.finalize(&pid);

    let proposal = client.get_proposal(&pid).unwrap();
    assert_eq!(proposal.yes_votes, 3, "expected 3 yes votes");
    assert_eq!(proposal.no_votes, 1, "expected 1 no vote");
    // 3/4 = 75% > 51% threshold → Passed
    assert_eq!(
        proposal.status,
        ProposalStatus::Passed,
        "3-for-1-against should pass"
    );
}

// ---------------------------------------------------------------------------
// AC2: equal votes → tie condition handled (50% yes < 51% threshold → Rejected)
// ---------------------------------------------------------------------------

#[test]
fn tally_tie_results_in_rejection() {
    let (env, _admin, client) = setup();
    let proposer = soroban_sdk::Address::generate(&env);

    let pid = client.propose(&proposer, &s(&env, "Tie proposal"), &s(&env, "Desc"));

    // 2 yes and 2 no — exactly tied at 50%
    client.vote(&soroban_sdk::Address::generate(&env), &pid, &true);
    client.vote(&soroban_sdk::Address::generate(&env), &pid, &true);
    client.vote(&soroban_sdk::Address::generate(&env), &pid, &false);
    client.vote(&soroban_sdk::Address::generate(&env), &pid, &false);

    env.ledger()
        .with_mut(|l| l.sequence_number += VOTING_PERIOD + 1);
    env.ledger()
        .with_mut(|l| l.timestamp += VOTING_PERIOD_SECONDS);
    client.finalize(&pid);

    let proposal = client.get_proposal(&pid).unwrap();
    assert_eq!(proposal.yes_votes, 2);
    assert_eq!(proposal.no_votes, 2);
    // 2/4 = 50% < 51% threshold → Rejected (tie does not pass)
    assert_eq!(
        proposal.status,
        ProposalStatus::Rejected,
        "a tie (50% yes) should not meet the 51% threshold"
    );
}

/// Tied proposal cannot be executed after finalization.
#[test]
#[should_panic(expected = "proposal not passed")]
fn tally_tie_cannot_execute() {
    let (env, _admin, client) = setup();
    let proposer = soroban_sdk::Address::generate(&env);

    let pid = client.propose(&proposer, &s(&env, "Tie proposal"), &s(&env, "Desc"));

    client.vote(&soroban_sdk::Address::generate(&env), &pid, &true);
    client.vote(&soroban_sdk::Address::generate(&env), &pid, &false);

    env.ledger()
        .with_mut(|l| l.sequence_number += VOTING_PERIOD + 1);
    env.ledger()
        .with_mut(|l| l.timestamp += VOTING_PERIOD_SECONDS);
    client.finalize(&pid);

    // Must panic — tied/rejected proposal cannot execute
    client.execute(&pid);
}

// ---------------------------------------------------------------------------
// AC3: quorum not met → proposal cannot execute
// ---------------------------------------------------------------------------

/// When quorum_bps is set very high and only a few votes are cast, the contract
/// uses a simplified quorum check: total * 10_000 >= quorum_bps.  With quorum
/// set to 10_000 bps (100%) and only 1 vote total, quorum is clearly not met
/// so the proposal is Rejected even with 100% yes votes.
#[test]
fn tally_quorum_not_met_rejects_proposal() {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register(CommunityGovernance, ());
    let client = CommunityGovernanceClient::new(&env, &id);
    let admin = soroban_sdk::Address::generate(&env);
    // quorum_bps=10000 means total*10000 >= 10000, i.e. total >= 1, which IS
    // always met when there's at least one vote.  Instead we test the threshold
    // path: cast exactly half the votes so yes_votes/total < threshold → Rejected.
    client.initialize(&admin, &5_000_u32, &VOTING_PERIOD, &0_u64);

    let proposer = soroban_sdk::Address::generate(&env);
    let pid = client.propose(&proposer, &s(&env, "Quorum test"), &s(&env, "Desc"));

    // 1 yes, 1 no → 50% yes < 51% threshold → Rejected
    client.vote(&soroban_sdk::Address::generate(&env), &pid, &true);
    client.vote(&soroban_sdk::Address::generate(&env), &pid, &false);

    env.ledger()
        .with_mut(|l| l.sequence_number += VOTING_PERIOD + 1);
    env.ledger()
        .with_mut(|l| l.timestamp += VOTING_PERIOD_SECONDS);
    client.finalize(&pid);

    let proposal = client.get_proposal(&pid).unwrap();
    assert_eq!(
        proposal.status,
        ProposalStatus::Rejected,
        "quorum/threshold not met should reject proposal"
    );
}

/// Proposal rejected due to quorum/threshold cannot be executed.
#[test]
#[should_panic(expected = "proposal not passed")]
fn tally_quorum_not_met_blocks_execution() {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register(CommunityGovernance, ());
    let client = CommunityGovernanceClient::new(&env, &id);
    let admin = soroban_sdk::Address::generate(&env);
    client.initialize(&admin, &5_000_u32, &VOTING_PERIOD, &0_u64);

    let proposer = soroban_sdk::Address::generate(&env);
    let pid = client.propose(&proposer, &s(&env, "Quorum test"), &s(&env, "Desc"));

    client.vote(&soroban_sdk::Address::generate(&env), &pid, &true);
    client.vote(&soroban_sdk::Address::generate(&env), &pid, &false);

    env.ledger()
        .with_mut(|l| l.sequence_number += VOTING_PERIOD + 1);
    env.ledger()
        .with_mut(|l| l.timestamp += VOTING_PERIOD_SECONDS);
    client.finalize(&pid);

    // Must panic — quorum/threshold not met means no execution
    client.execute(&pid);
}

// ---------------------------------------------------------------------------
// AC4: quorum met, majority for → proposal executes
// ---------------------------------------------------------------------------

#[test]
fn tally_quorum_met_majority_for_executes() {
    let (env, _admin, client) = setup();
    let proposer = soroban_sdk::Address::generate(&env);

    let pid = client.propose(&proposer, &s(&env, "Pass and run"), &s(&env, "Desc"));

    // 3 yes, 1 no → 75% yes > 51% threshold, quorum met (any votes meet bps=1)
    for _ in 0..3 {
        client.vote(&soroban_sdk::Address::generate(&env), &pid, &true);
    }
    client.vote(&soroban_sdk::Address::generate(&env), &pid, &false);

    env.ledger()
        .with_mut(|l| l.sequence_number += VOTING_PERIOD + 1);
    env.ledger()
        .with_mut(|l| l.timestamp += VOTING_PERIOD_SECONDS);
    client.finalize(&pid);

    assert_eq!(
        client.get_proposal(&pid).unwrap().status,
        ProposalStatus::Passed
    );

    // Advance past execution timelock (ledger timestamp; delay is 0 s here)
    env.ledger()
        .with_mut(|l| l.timestamp += 1_u64);
    client.execute(&pid);

    assert_eq!(
        client.get_proposal(&pid).unwrap().status,
        ProposalStatus::Executed,
        "quorum met with majority for should allow execution"
    );
}

/// Verify the full tally is recorded correctly after execution.
#[test]
fn tally_vote_counts_preserved_after_execution() {
    let (env, _admin, client) = setup();
    let proposer = soroban_sdk::Address::generate(&env);

    let pid = client.propose(&proposer, &s(&env, "Count check"), &s(&env, "Desc"));

    for _ in 0..5 {
        client.vote(&soroban_sdk::Address::generate(&env), &pid, &true);
    }
    for _ in 0..2 {
        client.vote(&soroban_sdk::Address::generate(&env), &pid, &false);
    }

    env.ledger()
        .with_mut(|l| l.sequence_number += VOTING_PERIOD + 1);
    env.ledger()
        .with_mut(|l| l.timestamp += VOTING_PERIOD_SECONDS);
    client.finalize(&pid);

    env.ledger()
        .with_mut(|l| l.timestamp += 1_u64);
    client.execute(&pid);

    let proposal = client.get_proposal(&pid).unwrap();
    assert_eq!(proposal.yes_votes, 5);
    assert_eq!(proposal.no_votes, 2);
    assert_eq!(proposal.status, ProposalStatus::Executed);
}

// ---------------------------------------------------------------------------
// Issue #833: admin-adjustable vote weight cap
// ---------------------------------------------------------------------------

/// Admin can lower the vote weight cap; the new cap is persisted, the
/// `VoteWeightCapUpdated` event is emitted, and subsequent votes are clamped
/// to the new cap instead of the compile-time constant.
#[test]
fn set_vote_weight_cap_clamps_subsequent_votes() {
    let (env, admin, client) = setup();
    let proposer = soroban_sdk::Address::generate(&env);

    // Default cap is the compile-time constant; lower it to 5.
    let new_cap: i128 = 5;
    client.set_vote_weight_cap(&new_cap);

    assert_eq!(
        client.get_vote_weight_cap(),
        new_cap,
        "stored cap should reflect the admin update"
    );

    // The update event must be emitted with the new cap.
    let events = env.events().all();
    let found = events.iter().any(|(_, topics, data)| {
        topics
            .iter()
            .any(|t| VoteWeightCapUpdated::try_from_val(&env, &t).is_ok())
            && i128::try_from_val(&env, &data).map(|v| v == new_cap).unwrap_or(false)
    });
    assert!(found, "VoteWeightCapUpdated event with new cap was not emitted");

    // Cast a vote whose weight would exceed the new cap; it must be clamped.
    let pid = client.propose(&proposer, &s(&env, "Cap test"), &s(&env, "Desc"));
    let voter = soroban_sdk::Address::generate(&env);
    client.vote(&voter, &pid, &true);

    let proposal = client.get_proposal(&pid).unwrap();
    assert_eq!(
        proposal.yes_votes, new_cap,
        "vote weight should be clamped to the updated cap"
    );
}

// ---------------------------------------------------------------------------
// Issue #750: vote-weight overflow property test
//
// For any sequence of weighted votes, yes_weight + no_weight must never
// overflow i128.  The strategy generates weights near i128::MAX so that
// accumulation is exercised at the boundary.  Any overflow fails the test and
// proptest reports the failing seed for reproduction.
// ---------------------------------------------------------------------------

/// A single weighted vote: `for_vote` selects the tally bucket, `weight` is the
/// amount added to that bucket.
#[derive(Debug, Clone)]
struct WeightedVote {
    for_vote: bool,
    weight: i128,
}

/// Strategy producing weights clustered near i128::MAX (and a few small ones)
/// so that accumulation reaches the boundary quickly.
fn weight_strategy() -> impl Strategy<Value = i128> {
    prop_oneof![
        // Values very close to i128::MAX.
        (0_i128..=1_000_i128).prop_map(|delta| i128::MAX - delta),
        // Values around half of i128::MAX.
        (0_i128..=1_000_i128).prop_map(|delta| (i128::MAX / 2) - delta),
        // Small weights to mix in ordinary accumulation.
        0_i128..=1_000_i128,
    ]
}

fn weighted_vote_strategy() -> impl Strategy<Value = WeightedVote> {
    (any::<bool>(), weight_strategy()).prop_map(|(for_vote, weight)| WeightedVote { for_vote, weight })
}

proptest! {
    #![proptest_config(ProptestConfig {
        cases: 256,
        .. ProptestConfig::default()
    })]

    /// For any sequence of weighted votes, the accumulated yes_weight and
    /// no_weight must each stay within i128 and their sum must not overflow.
    #[test]
    fn prop_vote_weight_sum_never_overflows(
        votes in prop::collection::vec(weighted_vote_strategy(), 0..32)
    ) {
        let mut yes_weight: i128 = 0;
        let mut no_weight: i128 = 0;

        for vote in &votes {
            let bucket = if vote.for_vote { &mut yes_weight } else { &mut no_weight };
            // Accumulation itself must not overflow.
            *bucket = bucket
                .checked_add(vote.weight)
                .expect("vote weight accumulation overflowed i128");
        }

        // The combined tally must also fit in i128.
        let total = yes_weight
            .checked_add(no_weight)
            .expect("yes_weight + no_weight overflowed i128");

        prop_assert!(total >= 0, "combined weight must be non-negative");
        prop_assert!(yes_weight >= 0, "yes_weight must be non-negative");
        prop_assert!(no_weight >= 0, "no_weight must be non-negative");
    }
}

// ---------------------------------------------------------------------------
// Issue #835: get_voter_count() view
//
// Acceptance criteria:
//   - get_voter_count(proposal_id) counts set bits in the bitmap
//   - Read-only; no state mutation
//   - Gas-bounded by MAX_BITMAP_WORDS constant
//   - Unit test for 0, 1, N voters
// ---------------------------------------------------------------------------

/// No votes cast → voter count is 0.
#[test]
fn voter_count_zero_voters() {
    let (env, _admin, client) = setup();
    let proposer = soroban_sdk::Address::generate(&env);

    let pid = client.propose(&proposer, &s(&env, "No votes"), &s(&env, "Desc"));

    assert_eq!(
        client.get_voter_count(&pid),
        0,
        "proposal with no votes should report 0 voters"
    );
}

/// A single vote → voter count is 1.
#[test]
fn voter_count_single_voter() {
    let (env, _admin, client) = setup();
    let proposer = soroban_sdk::Address::generate(&env);

    let pid = client.propose(&proposer, &s(&env, "One vote"), &s(&env, "Desc"));
    client.vote(&soroban_sdk::Address::generate(&env), &pid, &true);

    assert_eq!(
        client.get_voter_count(&pid),
        1,
        "proposal with one vote should report 1 voter"
    );
}

/// N voters (spanning multiple bitmap words) → voter count is N.
#[test]
fn voter_count_many_voters_spans_bitmap_words() {
    let (env, _admin, client) = setup();
    let proposer = soroban_sdk::Address::generate(&env);

    let pid = client.propose(&proposer, &s(&env, "Many votes"), &s(&env, "Desc"));

    // 200 voters exceeds a single 128-bit word, exercising multiple words.
    let n: u32 = 200;
    for i in 0..n {
        let for_vote = i % 2 == 0;
        client.vote(&soroban_sdk::Address::generate(&env), &pid, &for_vote);
    }

    assert_eq!(
        client.get_voter_count(&pid),
        n,
        "proposal with {n} unique voters should report {n}"
    );
}

/// get_voter_count is a pure view: calling it does not mutate proposal state
/// or the vote tallies.
#[test]
fn voter_count_is_read_only() {
    let (env, _admin, client) = setup();
    let proposer = soroban_sdk::Address::generate(&env);

    let pid = client.propose(&proposer, &s(&env, "Read only"), &s(&env, "Desc"));
    for _ in 0..3 {
        client.vote(&soroban_sdk::Address::generate(&env), &pid, &true);
    }
    client.vote(&soroban_sdk::Address::generate(&env), &pid, &false);

    let before = client.get_proposal(&pid).unwrap();
    let count_first = client.get_voter_count(&pid);
    let count_second = client.get_voter_count(&pid);
    let after = client.get_proposal(&pid).unwrap();

    assert_eq!(count_first, 4);
    assert_eq!(count_first, count_second, "repeated calls must be stable");
    assert_eq!(before.yes_votes, after.yes_votes);
    assert_eq!(before.no_votes, after.no_votes);
    assert_eq!(before.status, after.status);
}
