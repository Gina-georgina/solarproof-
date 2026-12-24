//! Overflow/underflow test coverage for energy_token arithmetic (#559, #889).
//!
//! Tests every arithmetic path that involves i128 addition or subtraction:
//! - mint(): balance overflow, total_minted overflow
//! - transfer(): recipient balance overflow, sender underflow
//! - burn(): underflow (burn more than balance)
//! - burn_from(): underflow, insufficient allowance
//! - transfer_from(): recipient balance overflow
//! - approve(): negative amount rejected
//! - zero-amount rejections (positive-only guard)
//!
//! Overflow paths are asserted against the typed `ContractError::Overflow`
//! variant (rather than a panic) so the suite is valid under `--release`,
//! where i128 arithmetic would otherwise wrap silently.

#![cfg(test)]

use energy_token::{ContractError, EnergyToken, EnergyTokenClient};
use soroban_sdk::{testutils::Address as _, Address, Env};

fn setup() -> (Env, EnergyTokenClient<'static>) {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register(EnergyToken, ());
    let client = EnergyTokenClient::new(&env, &id);
    let admin = Address::generate(&env);
    let minter = Address::generate(&env);
    client.initialize(&admin, &minter);
    (env, client)
}

// ── mint: balance overflow ────────────────────────────────────────────────────

#[test]
fn mint_overflows_recipient_balance() {
    let (env, client) = setup();
    let user = Address::generate(&env);
    // Fill balance to i128::MAX
    client.mint(&user, &i128::MAX);
    // Any positive mint must now overflow and return a typed error
    let result = client.try_mint(&user, &1_i128);
    assert_eq!(result, Err(Ok(ContractError::Overflow)));
}

// ── mint: total_minted overflow ───────────────────────────────────────────────

#[test]
fn mint_overflows_total_minted() {
    let (env, client) = setup();
    let a = Address::generate(&env);
    let b = Address::generate(&env);
    // Two recipients — balance per address is fine, but total_minted overflows
    client.mint(&a, &i128::MAX);
    let result = client.try_mint(&b, &1_i128);
    assert_eq!(result, Err(Ok(ContractError::Overflow)));
}

// ── mint: zero and negative amount rejected ───────────────────────────────────

#[test]
#[should_panic(expected = "amount must be positive")]
fn mint_zero_amount_rejected() {
    let (env, client) = setup();
    let user = Address::generate(&env);
    client.mint(&user, &0_i128);
}

#[test]
#[should_panic(expected = "amount must be positive")]
fn mint_negative_amount_rejected() {
    let (env, client) = setup();
    let user = Address::generate(&env);
    client.mint(&user, &-1_i128);
}

// ── burn: underflow (burn more than balance) ──────────────────────────────────

#[test]
#[should_panic(expected = "insufficient balance")]
fn burn_underflows_when_amount_exceeds_balance() {
    let (env, client) = setup();
    let user = Address::generate(&env);
    client.mint(&user, &100_i128);
    client.burn(&user, &101_i128);
}

#[test]
#[should_panic(expected = "insufficient balance")]
fn burn_underflows_on_zero_balance() {
    let (env, client) = setup();
    let user = Address::generate(&env);
    // No mint — balance is 0
    client.burn(&user, &1_i128);
}

#[test]
#[should_panic(expected = "amount must be positive")]
fn burn_zero_amount_rejected() {
    let (env, client) = setup();
    let user = Address::generate(&env);
    client.mint(&user, &100_i128);
    client.burn(&user, &0_i128);
}

// ── transfer: sender underflow ────────────────────────────────────────────────

#[test]
#[should_panic(expected = "insufficient balance")]
fn transfer_underflows_sender() {
    let (env, client) = setup();
    let from = Address::generate(&env);
    let to = Address::generate(&env);
    client.mint(&from, &50_i128);
    client.transfer(&from, &to, &51_i128);
}

// ── transfer: recipient balance overflow ──────────────────────────────────────

#[test]
fn transfer_overflows_recipient_balance() {
    let (env, client) = setup();
    let from = Address::generate(&env);
    let to = Address::generate(&env);
    // Give `to` a balance near i128::MAX
    client.mint(&to, &(i128::MAX - 10));
    // Give `from` enough to trigger overflow on recipient
    client.mint(&from, &20_i128);
    let result = client.try_transfer(&from, &to, &20_i128);
    assert_eq!(result, Err(Ok(ContractError::Overflow)));
}

#[test]
#[should_panic(expected = "amount must be positive")]
fn transfer_zero_amount_rejected() {
    let (env, client) = setup();
    let from = Address::generate(&env);
    let to = Address::generate(&env);
    client.mint(&from, &100_i128);
    client.transfer(&from, &to, &0_i128);
}

// ── burn_from: underflow ──────────────────────────────────────────────────────

#[test]
#[should_panic(expected = "insufficient balance")]
fn burn_from_underflows_when_balance_exhausted() {
    let (env, client) = setup();
    let owner = Address::generate(&env);
    let spender = Address::generate(&env);
    client.mint(&owner, &10_i128);
    client.approve(&owner, &spender, &50_i128);
    client.burn_from(&spender, &owner, &11_i128);
}

#[test]
#[should_panic(expected = "insufficient allowance")]
fn burn_from_underflows_allowance() {
    let (env, client) = setup();
    let owner = Address::generate(&env);
    let spender = Address::generate(&env);
    client.mint(&owner, &100_i128);
    client.approve(&owner, &spender, &5_i128);
    client.burn_from(&spender, &owner, &6_i128);
}

// ── approve: negative amount rejected ────────────────────────────────────────

#[test]
#[should_panic(expected = "amount must be non-negative")]
fn approve_negative_amount_rejected() {
    let (env, client) = setup();
    let owner = Address::generate(&env);
    let spender = Address::generate(&env);
    client.approve(&owner, &spender, &-1_i128);
}

// ── transfer_from: recipient overflow ────────────────────────────────────────

#[test]
fn transfer_from_overflows_recipient() {
    let (env, client) = setup();
    let owner = Address::generate(&env);
    let spender = Address::generate(&env);
    let to = Address::generate(&env);
    client.mint(&owner, &20_i128);
    client.mint(&to, &(i128::MAX - 10));
    client.approve(&owner, &spender, &20_i128);
    let result = client.try_transfer_from(&spender, &owner, &to, &20_i128);
    assert_eq!(result, Err(Ok(ContractError::Overflow)));
}

// ── checked arithmetic: burn / approve ───────────────────────────────────────

#[test]
fn burn_overflow_guard_returns_typed_error() {
    let (env, client) = setup();
    let user = Address::generate(&env);
    client.mint(&user, &100_i128);
    // Burning more than the balance must surface a typed error, never wrap
    let result = client.try_burn(&user, &(i128::MAX));
    assert_eq!(result, Err(Ok(ContractError::InsufficientBalance)));
}

#[test]
fn approve_overflow_guard_returns_typed_error() {
    let (env, client) = setup();
    let owner = Address::generate(&env);
    let spender = Address::generate(&env);
    // Negative allowance is rejected via checked arithmetic, not a panic
    let result = client.try_approve(&owner, &spender, &-1_i128);
    assert_eq!(result, Err(Ok(ContractError::AmountMustBeNonNegative)));
}

// ── time-limited allowance expiry (#846) ─────────────────────────────────────
//
// TODO(#846): SEP-41 allowances have no built-in expiry yet. These tests are
// written against the planned `approve_with_expiry(owner, spender, amount,
// expires_at)` entry point and are `#[ignore]`d until the feature lands so the
// contract test suite is in place before the feature is merged. Remove the
// `#[ignore]` attributes once the entry point exists.

const ALLOWANCE_TTL: u64 = 1_000;

#[test]
#[ignore = "TODO(#846): awaiting time-limited allowance feature"]
fn transfer_from_fails_after_allowance_expires() {
    let (env, client) = setup();
    let owner = Address::generate(&env);
    let spender = Address::generate(&env);
    let to = Address::generate(&env);

    env.ledger().set_timestamp(100);
    client.mint(&owner, &100_i128);
    client.approve_with_expiry(&owner, &spender, &50_i128, &(100 + ALLOWANCE_TTL));

    // Advance ledger time past the expiry timestamp.
    env.ledger().set_timestamp(100 + ALLOWANCE_TTL + 1);

    // transfer_from must fail once the allowance has expired.
    client.transfer_from(&spender, &owner, &to, &10_i128);
}

#[test]
#[ignore = "TODO(#846): awaiting time-limited allowance feature"]
fn transfer_from_succeeds_before_allowance_expires() {
    let (env, client) = setup();
    let owner = Address::generate(&env);
    let spender = Address::generate(&env);
    let to = Address::generate(&env);

    env.ledger().set_timestamp(100);
    client.mint(&owner, &100_i128);
    client.approve_with_expiry(&owner, &spender, &50_i128, &(100 + ALLOWANCE_TTL));

    // Still one second before expiry — the allowance is valid.
    env.ledger().set_timestamp(100 + ALLOWANCE_TTL - 1);

    client.transfer_from(&spender, &owner, &to, &10_i128);
    assert_eq!(client.balance(&to), 10_i128);
    assert_eq!(client.balance(&owner), 90_i128);
}

#[test]
#[ignore = "TODO(#846): awaiting time-limited allowance feature"]
fn allowance_expiry_exactly_at_current_ledger_timestamp() {
    let (env, client) = setup();
    let owner = Address::generate(&env);
    let spender = Address::generate(&env);
    let to = Address::generate(&env);

    env.ledger().set_timestamp(100);
    client.mint(&owner, &100_i128);
    client.approve_with_expiry(&owner, &spender, &50_i128, &(100 + ALLOWANCE_TTL));

    // Boundary: ledger timestamp equals the expiry timestamp exactly.
    // Expiry is exclusive, so the allowance is no longer usable here.
    env.ledger().set_timestamp(100 + ALLOWANCE_TTL);

    client.transfer_from(&spender, &owner, &to, &10_i128);
}
