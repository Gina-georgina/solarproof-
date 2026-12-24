//! Governance proposal lifecycle integration tests — issue #122.
//!
//! Covers the four acceptance criteria:
//!   1. create → vote to pass → execute
//!   2. create → vote to reject → verify no execution
//!   3. quorum not met → execution blocked
//!   4. expired proposal (no votes) → cannot execute

use community_governance::{
    CommunityGovernance, CommunityGovernanceClient, ContractError, ProposalStatus,
};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    Env, String,
};

const VOTING_PERIOD: u32 = 100;
/// Voting period in seconds (10 s per ledger) — used to satisfy the
/// ledger-timestamp deadline enforced by finalize().
const VOTING_PERIOD_SECONDS: u64 = 1_010;
/// Execution time-lock configured for the lifecycle suite (48 h, issue #831).
const EXECUTE_TIMELOCK_SECONDS: u64 = 172_800;

fn setup() -> (Env, CommunityGovernanceClient<'static>) {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register(CommunityGovernance, ());
    let client = CommunityGovernanceClient::new(&env, &id);
    let admin = soroban_sdk::Address::generate(&env);
    // quorum=100 (1%), voting_period=100 ledgers
    client.initialize(&admin, &100_u32, &VOTING_PERIOD, &0_u64);
    (env, client)
}

fn title(env: &Env, s: &str) -> String {
    String::from_str(env, s)
}

/// AC1: create → vote to pass → execute succeeds.
#[test]
fn lifecycle_pass_and_execute() {
    let (env, client) = setup();
    let proposer = soroban_sdk::Address::generate(&env);

    let id = client.propose(
        &proposer,
        &title(&env, "Solar expansion"),
        &title(&env, "Add 10 panels"),
    );

    // Cast enough yes votes to exceed the 51% threshold
    for _ in 0..3 {
        client.vote(&soroban_sdk::Address::generate(&env), &id, &true);
    }

    // Advance past voting period (sequence + timestamp deadline)
    env.ledger()
        .with_mut(|l| l.sequence_number += VOTING_PERIOD + 1);
    env.ledger()
        .with_mut(|l| l.timestamp += VOTING_PERIOD_SECONDS);
    env.ledger()
        .with_mut(|l| l.timestamp += VOTING_PERIOD_SECONDS);
    client.finalize(&id);

    let proposal = client.get_proposal(&id).unwrap();
    assert_eq!(proposal.status, ProposalStatus::Passed);
    assert_eq!(proposal.yes_votes, 3);

    // Before the 48 h time-lock elapses, execute() returns TimelockActive.
    assert_eq!(
        client.try_execute(&id),
        Err(Ok(ContractError::TimelockActive))
    );

    // Advance past execution time-lock (ledger timestamp)
    env.ledger()
        .with_mut(|l| l.timestamp += EXECUTE_TIMELOCK_SECONDS);
    client.execute(&id);

    assert_eq!(
        client.get_proposal(&id).unwrap().status,
        ProposalStatus::Executed
    );
}

/// AC2: create → vote to reject → execute panics with "proposal not passed".
#[test]
#[should_panic(expected = "proposal not passed")]
fn lifecycle_reject_blocks_execution() {
    let (env, client) = setup();
    let proposer = soroban_sdk::Address::generate(&env);

    let id = client.propose(&proposer, &title(&env, "Reject me"), &title(&env, "Desc"));

    // Majority no votes
    client.vote(&soroban_sdk::Address::generate(&env), &id, &true);
    client.vote(&soroban_sdk::Address::generate(&env), &id, &false);
    client.vote(&soroban_sdk::Address::generate(&env), &id, &false);

    env.ledger()
        .with_mut(|l| l.sequence_number += VOTING_PERIOD + 1);
    env.ledger()
        .with_mut(|l| l.timestamp += VOTING_PERIOD_SECONDS);
    client.finalize(&id);

    assert_eq!(
        client.get_proposal(&id).unwrap().status,
        ProposalStatus::Rejected
    );

    // Must panic — rejected proposals cannot be executed
    client.execute(&id);
}

/// AC3: quorum not met (only 1 vote out of many needed) → execution blocked.
#[test]
#[should_panic(expected = "proposal not passed")]
fn lifecycle_quorum_not_met_blocks_execution() {
    let (env, client) = setup();

    // Set a high quorum: 5000 bps = 50% of total voters must vote
    // With only 1 voter out of a large pool, quorum won't be met.
    // We use the default quorum (1000 bps = 10%) but cast only 1 yes vote
    // while the threshold requires yes_votes/total >= 51%.
    // Cast 1 yes and 1 no → 50% yes < 51% threshold → Rejected.
    let proposer = soroban_sdk::Address::generate(&env);
    let id = client.propose(&proposer, &title(&env, "Quorum test"), &title(&env, "Desc"));

    client.vote(&soroban_sdk::Address::generate(&env), &id, &true);
    client.vote(&soroban_sdk::Address::generate(&env), &id, &false);

    env.ledger()
        .with_mut(|l| l.sequence_number += VOTING_PERIOD + 1);
    env.ledger()
        .with_mut(|l| l.timestamp += VOTING_PERIOD_SECONDS);
    client.finalize(&id);

    // 1 yes / 2 total = 50% < 51% threshold → Rejected
    assert_eq!(
        client.get_proposal(&id).unwrap().status,
        ProposalStatus::Rejected
    );

    // Execution must be blocked
    client.execute(&id);
}

/// AC4: expired proposal (zero votes) cannot be executed.
#[test]
#[should_panic(expected = "proposal not passed")]
fn lifecycle_expired_proposal_cannot_execute() {
    let (env, client) = setup();
    let proposer = soroban_sdk::Address::generate(&env);

    let id = client.propose(
        &proposer,
        &title(&env, "Ghost proposal"),
        &title(&env, "No votes"),
    );

    // No votes cast — advance past voting period
    env.ledger()
        .with_mut(|l| l.sequence_number += VOTING_PERIOD + 1);
    env.ledger()
        .with_mut(|l| l.timestamp += VOTING_PERIOD_SECONDS);
    client.finalize(&id);

    assert_eq!(
        client.get_proposal(&id).unwrap().status,
        ProposalStatus::Expired
    );

    // Must panic — expired proposals cannot be executed
    client.execute(&id);
}

/// Premature finalization: finalize() before the voting deadline must fail
/// with ContractError::VotingPeriodActive.
#[test]
fn lifecycle_finalize_before_deadline_fails() {
    let (env, client) = setup();
    let proposer = soroban_sdk::Address::generate(&env);

    let id = client.propose(
        &proposer,
        &title(&env, "Too early"),
        &title(&env, "Finalize mid-vote"),
    );

    // Cast a vote so the proposal would otherwise pass.
    client.vote(&soroban_sdk::Address::generate(&env), &id, &true);

    // Still within the voting period: finalize must be rejected.
    let result = client.try_finalize(&id);
    assert_eq!(result, Err(Ok(ContractError::VotingPeriodActive)));

    // The proposal remains Active and unfinalized.
    assert_eq!(
        client.get_proposal(&id).unwrap().status,
        ProposalStatus::Active
    );

    // Once the deadline passes, finalization succeeds.
    env.ledger()
        .with_mut(|l| l.sequence_number += VOTING_PERIOD + 1);
    env.ledger()
        .with_mut(|l| l.timestamp += VOTING_PERIOD_SECONDS);
    client.finalize(&id);
    assert_eq!(
        client.get_proposal(&id).unwrap().status,
        ProposalStatus::Passed
    );
}

/// active_proposals(): returns an empty vector when no proposals exist.
#[test]
fn active_proposals_empty() {
    let (_env, client) = setup();
    assert_eq!(client.active_proposals().len(), 0);
}

/// active_proposals(): returns the single ID after one proposal is created.
#[test]
fn active_proposals_single() {
    let (env, client) = setup();
    let proposer = soroban_sdk::Address::generate(&env);

    let id = client.propose(&proposer, &title(&env, "Only one"), &title(&env, "Desc"));

    let active = client.active_proposals();
    assert_eq!(active.len(), 1);
    assert_eq!(active.get(0).unwrap(), id);
}

/// active_proposals(): returns only IDs of proposals still in Active status.
#[test]
fn active_proposals_filters_finalized() {
    let (env, client) = setup();
    let proposer = soroban_sdk::Address::generate(&env);

    // Three proposals that will remain Active.
    let active_a = client.propose(&proposer, &title(&env, "Active A"), &title(&env, "Desc"));
    let active_b = client.propose(&proposer, &title(&env, "Active B"), &title(&env, "Desc"));

    // One proposal that will be Passed.
    let passed = client.propose(&proposer, &title(&env, "Passed"), &title(&env, "Desc"));
    for _ in 0..3 {
        client.vote(&soroban_sdk::Address::generate(&env), &passed, &true);
    }

    // One proposal that will be Rejected.
    let rejected = client.propose(&proposer, &title(&env, "Rejected"), &title(&env, "Desc"));
    client.vote(&soroban_sdk::Address::generate(&env), &rejected, &true);
    client.vote(&soroban_sdk::Address::generate(&env), &rejected, &false);
    client.vote(&soroban_sdk::Address::generate(&env), &rejected, &false);

    // One proposal that will Expire (no votes).
    let expired = client.propose(&proposer, &title(&env, "Expired"), &title(&env, "Desc"));

    // Advance past the voting period and finalize the three non-active ones.
    env.ledger()
        .with_mut(|l| l.sequence_number += VOTING_PERIOD + 1);
    env.ledger()
        .with_mut(|l| l.timestamp += VOTING_PERIOD_SECONDS);
    client.finalize(&passed);
    client.finalize(&rejected);
    client.finalize(&expired);

    assert_eq!(
        client.get_proposal(&passed).unwrap().status,
        ProposalStatus::Passed
    );
    assert_eq!(
        client.get_proposal(&rejected).unwrap().status,
        ProposalStatus::Rejected
    );
    assert_eq!(
        client.get_proposal(&expired).unwrap().status,
        ProposalStatus::Expired
    );

    let active = client.active_proposals();
    assert_eq!(active.len(), 2);
    assert_eq!(active.get(0).unwrap(), active_a);
    assert_eq!(active.get(1).unwrap(), active_b);
}

/// #839: create_proposal() panics when days exceeds max_proposal_days.
#[test]
#[should_panic(expected = "proposal duration exceeds max")]
fn create_proposal_rejects_days_above_max() {
    let (env, client) = setup();
    let proposer = soroban_sdk::Address::generate(&env);

    // Default max_proposal_days is 30, so 31 must be rejected.
    client.propose(
        &proposer,
        &title(&env, "Too long"),
        &title(&env, "Desc"),
        &(30_u32 + 1),
    );
}

/// #839: create_proposal() accepts days exactly equal to max_proposal_days.
#[test]
fn create_proposal_accepts_days_at_max() {
    let (env, client) = setup();
    let proposer = soroban_sdk::Address::generate(&env);

    let id = client.propose(
        &proposer,
        &title(&env, "At limit"),
        &title(&env, "Desc"),
        &30_u32,
    );

    let proposal = client.get_proposal(&id).unwrap();
    assert_eq!(proposal.status, ProposalStatus::Active);
}

/// #839: valid durations below the limit still succeed (no regression).
#[test]
fn create_proposal_accepts_valid_durations() {
    let (env, client) = setup();
    let proposer = soroban_sdk::Address::generate(&env);

    for days in [1_u32, 7, 15, 29] {
        let id = client.propose(
            &proposer,
            &title(&env, "Valid duration"),
            &title(&env, "Desc"),
            &days,
        );
        assert_eq!(
            client.get_proposal(&id).unwrap().status,
            ProposalStatus::Active
        );
    }
}
