extern crate std;

use super::*;
use ed25519_dalek::{Signer, SigningKey};
use soroban_sdk::{
    auth::{ContractContext, ContractExecutable, CreateContractHostFnContext},
    map,
    testutils::{storage::Instance as _, Address as _, Events as _, Ledger, MuxedAddress as _},
    vec, Address, Env, Event, IntoVal, MuxedAddress, Symbol, Val,
};

// Made by scripts/gen-pq-testdata.ts with @noble/post-quantum, the library the
// browser wallet uses, so these tests also check that its signatures verify
// under the Soroban host.
const OWNER_PK: &[u8; 1312] = include_bytes!("../testdata/owner.pk");
const OWNER_SIG_PAYLOAD1: &[u8; 2420] = include_bytes!("../testdata/owner_payload1.sig");
const OTHER_SIG_PAYLOAD1: &[u8; 2420] = include_bytes!("../testdata/other_payload1.sig");
const OTHER_PK: &[u8; 1312] = include_bytes!("../testdata/other.pk");
// rotate_owner proofs over ACCOUNT_ID, by the other key and by the owner's own key.
const OTHER_ROTATE: &[u8; 2420] = include_bytes!("../testdata/other_rotate.sig");
const OWNER_ROTATE: &[u8; 2420] = include_bytes!("../testdata/owner_rotate.sig");
/// The contract id the proofs were made for (32 bytes of 5).
const ACCOUNT_ID: &str = "CACQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQLC2U";

const NOW: u64 = 1_800_000_000;
const LIMIT: i128 = 50_0000000; // 50 units of a 7-decimal token

struct Setup {
    env: Env,
    account: Address,
    client: PappusAccountClient<'static>,
    usdc: Address,
    eurc: Address,
    agent: SigningKey,
}

fn policy(env: &Env, token: &Address, limit: i128, max_per_tx: i128, period: u64, recipients: Vec<Address>) -> AgentPolicy {
    AgentPolicy {
        limits: map![env, (token.clone(), TokenLimit { limit, max_per_tx })],
        period,
        recipients,
        expires_at: env.ledger().timestamp() + 7 * DAY,
    }
}

fn setup() -> Setup {
    let env = Env::default();
    env.ledger().set_timestamp(NOW);
    let owner = BytesN::from_array(&env, OWNER_PK);
    let account = Address::from_str(&env, ACCOUNT_ID);
    env.register_at(&account, PappusAccount, (owner,));
    let client = PappusAccountClient::new(&env, &account);
    let usdc = Address::generate(&env);
    let eurc = Address::generate(&env);
    let agent = SigningKey::from_bytes(&[3; 32]);
    let s = Setup { env, account, client, usdc, eurc, agent };
    grant(&s, &s.agent, policy(&s.env, &s.usdc, LIMIT, 0, DAY, vec![&s.env]));
    s
}

/// Add an agent as the owner (auth mocked; owner signatures are tested separately).
fn grant(s: &Setup, key: &SigningKey, p: AgentPolicy) {
    s.env.mock_all_auths();
    s.client.add_agent(&agent_pk(&s.env, key), &p);
    s.env.set_auths(&[]);
}

fn agent_pk(env: &Env, key: &SigningKey) -> BytesN<32> {
    BytesN::from_array(env, &key.verifying_key().to_bytes())
}

fn agent_sig(env: &Env, key: &SigningKey, payload: &BytesN<32>) -> Val {
    Signature::Agent(AgentSignature {
        public_key: agent_pk(env, key),
        signature: BytesN::from_array(env, &key.sign(&payload.to_array()).to_bytes()),
    })
    .into_val(env)
}

fn transfer_to(env: &Env, token: &Address, from: &Address, to: Val, amount: i128) -> Context {
    Context::Contract(ContractContext {
        contract: token.clone(),
        fn_name: symbol_short!("transfer"),
        args: vec![env, from.into_val(env), to, amount.into_val(env)],
    })
}

fn transfer(env: &Env, token: &Address, from: &Address, amount: i128) -> Context {
    transfer_to(env, token, from, Address::generate(env).into_val(env), amount)
}

fn call(env: &Env, contract: &Address, name: &str, args: Vec<Val>) -> Context {
    Context::Contract(ContractContext { contract: contract.clone(), fn_name: Symbol::new(env, name), args })
}

fn payload(env: &Env, byte: u8) -> BytesN<32> {
    BytesN::from_array(env, &[byte; 32])
}

fn check(s: &Setup, payload: &BytesN<32>, signature: Val, contexts: Vec<Context>) -> Result<(), Result<Error, soroban_sdk::InvokeError>> {
    s.env.try_invoke_contract_check_auth::<Error>(&s.account, payload, signature, &contexts)
}

/// Sign `contexts` as `key` over a fresh payload.
fn as_agent(s: &Setup, key: &SigningKey, byte: u8, contexts: Vec<Context>) -> Result<(), Result<Error, soroban_sdk::InvokeError>> {
    let p = payload(&s.env, byte);
    check(s, &p, agent_sig(&s.env, key, &p), contexts)
}

fn spend(s: &Setup, byte: u8, amount: i128) -> Result<(), Result<Error, soroban_sdk::InvokeError>> {
    as_agent(s, &s.agent, byte, vec![&s.env, transfer(&s.env, &s.usdc, &s.account, amount)])
}

fn spent(s: &Setup) -> i128 {
    s.client.spent(&agent_pk(&s.env, &s.agent), &s.usdc)
}

// --- owner -----------------------------------------------------------------

#[test]
fn owner_signature_from_browser_library_verifies() {
    let s = setup();
    let sig = Signature::Owner(BytesN::from_array(&s.env, OWNER_SIG_PAYLOAD1));
    let ctx = vec![&s.env, transfer(&s.env, &s.usdc, &s.account, 1_000_000_0000000)];
    assert_eq!(check(&s, &payload(&s.env, 1), sig.into_val(&s.env), ctx), Ok(()));
}

#[test]
fn owner_signature_over_a_different_payload_fails() {
    let s = setup();
    let sig = Signature::Owner(BytesN::from_array(&s.env, OWNER_SIG_PAYLOAD1));
    assert!(check(&s, &payload(&s.env, 2), sig.into_val(&s.env), vec![&s.env]).is_err());
}

#[test]
fn signature_from_another_ml_dsa_key_fails() {
    let s = setup();
    let sig = Signature::Owner(BytesN::from_array(&s.env, OTHER_SIG_PAYLOAD1));
    assert!(check(&s, &payload(&s.env, 1), sig.into_val(&s.env), vec![&s.env]).is_err());
}

#[test]
fn owner_can_authorize_contract_creation() {
    let s = setup();
    let sig = Signature::Owner(BytesN::from_array(&s.env, OWNER_SIG_PAYLOAD1));
    let ctx = vec![
        &s.env,
        Context::CreateContractHostFn(CreateContractHostFnContext {
            executable: ContractExecutable::Wasm(BytesN::from_array(&s.env, &[0; 32])),
            salt: BytesN::from_array(&s.env, &[0; 32]),
        }),
    ];
    assert_eq!(check(&s, &payload(&s.env, 1), sig.into_val(&s.env), ctx), Ok(()));
}

#[test]
fn owner_path_ignores_agent_rules() {
    // Administration, other accounts' funds, any recipient, any amount: the owner signs for everything.
    let s = setup();
    let sig = Signature::Owner(BytesN::from_array(&s.env, OWNER_SIG_PAYLOAD1));
    let ctx = vec![
        &s.env,
        call(&s.env, &s.account, "revoke_all", vec![&s.env]),
        call(&s.env, &s.account, "remove_agent", vec![&s.env, agent_pk(&s.env, &s.agent).into_val(&s.env)]),
        transfer(&s.env, &s.eurc, &s.account, i128::MAX),
    ];
    assert_eq!(check(&s, &payload(&s.env, 1), sig.into_val(&s.env), ctx), Ok(()));
}

// --- agents: spending --------------------------------------------------------

#[test]
fn agent_transfer_within_limit_is_allowed_and_counted() {
    let s = setup();
    assert_eq!(spend(&s, 5, 20_0000000), Ok(()));
    assert_eq!(spent(&s), 20_0000000);
}

#[test]
fn agent_limit_accumulates_across_authorizations() {
    let s = setup();
    assert_eq!(spend(&s, 10, 30_0000000), Ok(()));
    assert_eq!(spend(&s, 11, 20_0000000), Ok(()));
    assert_eq!(spend(&s, 12, 1), Err(Ok(Error::LimitExceeded)));
}

#[test]
fn agent_limit_counts_every_transfer_in_one_authorization() {
    let s = setup();
    let ctx = vec![
        &s.env,
        transfer(&s.env, &s.usdc, &s.account, 30_0000000),
        transfer(&s.env, &s.usdc, &s.account, 30_0000000),
    ];
    assert_eq!(as_agent(&s, &s.agent, 6, ctx), Err(Ok(Error::LimitExceeded)));
}

#[test]
fn agent_spend_emits_an_event_with_the_window_total() {
    let s = setup();
    let to = Address::generate(&s.env);
    assert_eq!(spend(&s, 13, 5_0000000), Ok(()));
    let ctx = vec![&s.env, transfer_to(&s.env, &s.usdc, &s.account, to.into_val(&s.env), 7_0000000)];
    assert_eq!(as_agent(&s, &s.agent, 14, ctx), Ok(()));
    let expected = AgentSpent {
        agent: agent_pk(&s.env, &s.agent),
        token: s.usdc.clone(),
        to,
        amount: 7_0000000,
        window_total: 12_0000000,
    }
    .to_xdr(&s.env, &s.account);
    assert!(s.env.events().all().events().contains(&expected));
}

#[test]
fn agent_cannot_move_a_token_it_was_not_granted() {
    let s = setup();
    let ctx = vec![&s.env, transfer(&s.env, &s.eurc, &s.account, 1)];
    assert_eq!(as_agent(&s, &s.agent, 9, ctx), Err(Ok(Error::TokenNotAllowed)));
}

#[test]
fn agent_cannot_move_another_accounts_funds() {
    // CAP-71: with delegated signers, this account's __check_auth can be asked
    // to approve a transfer whose `from` is a different account.
    let s = setup();
    let other = Address::generate(&s.env);
    let ctx = vec![&s.env, transfer(&s.env, &s.usdc, &other, 1)];
    assert_eq!(as_agent(&s, &s.agent, 40, ctx), Err(Ok(Error::NotOwnFunds)));
    // A malformed `from` is refused the same way.
    let ctx = vec![
        &s.env,
        call(&s.env, &s.usdc, "transfer", vec![&s.env, 5u32.into_val(&s.env), s.account.into_val(&s.env), 1i128.into_val(&s.env)]),
    ];
    assert_eq!(as_agent(&s, &s.agent, 41, ctx), Err(Ok(Error::NotOwnFunds)));
    assert_eq!(spent(&s), 0);
}

#[test]
fn agent_cannot_approve_or_call_other_functions() {
    let s = setup();
    for name in ["approve", "burn", "transfer_from", "add_agent", "rotate_owner", "revoke_all"] {
        let ctx = vec![&s.env, call(&s.env, &s.usdc, name, vec![&s.env])];
        assert_eq!(as_agent(&s, &s.agent, 30, ctx), Err(Ok(Error::NotAllowed)), "{name}");
        let ctx = vec![&s.env, call(&s.env, &s.account, name, vec![&s.env])];
        assert_eq!(as_agent(&s, &s.agent, 30, ctx), Err(Ok(Error::NotAllowed)), "{name} on the account");
    }
}

#[test]
fn agent_cannot_authorize_contract_creation() {
    let s = setup();
    let ctx = vec![
        &s.env,
        Context::CreateContractHostFn(CreateContractHostFnContext {
            executable: ContractExecutable::Wasm(BytesN::from_array(&s.env, &[0; 32])),
            salt: BytesN::from_array(&s.env, &[0; 32]),
        }),
    ];
    assert_eq!(as_agent(&s, &s.agent, 31, ctx), Err(Ok(Error::NotAllowed)));
}

#[test]
fn negative_or_zero_amounts_are_rejected() {
    let s = setup();
    for amount in [0i128, -5] {
        assert_eq!(spend(&s, 32, amount), Err(Ok(Error::InvalidAmount)));
    }
}

#[test]
fn forged_agent_signature_fails() {
    let s = setup();
    let p = payload(&s.env, 35);
    let other = payload(&s.env, 36);
    let ctx = vec![&s.env, transfer(&s.env, &s.usdc, &s.account, 1)];
    // Signed over a different payload.
    assert!(check(&s, &p, agent_sig(&s.env, &s.agent, &other), ctx).is_err());
}

// --- agents: per-payment cap and recipients ----------------------------------

#[test]
fn max_per_tx_caps_each_payment() {
    let s = setup();
    let capped = SigningKey::from_bytes(&[6; 32]);
    grant(&s, &capped, policy(&s.env, &s.usdc, LIMIT, 10_0000000, DAY, vec![&s.env]));
    let pay = |byte: u8, amount: i128| as_agent(&s, &capped, byte, vec![&s.env, transfer(&s.env, &s.usdc, &s.account, amount)]);
    assert_eq!(pay(50, 10_0000000), Ok(()));
    assert_eq!(pay(51, 10_0000001), Err(Ok(Error::PerTxLimitExceeded)));
    // Each transfer in one authorization is a payment of its own.
    let two = vec![
        &s.env,
        transfer(&s.env, &s.usdc, &s.account, 10_0000000),
        transfer(&s.env, &s.usdc, &s.account, 10_0000000),
    ];
    assert_eq!(as_agent(&s, &capped, 52, two), Ok(()));
    assert_eq!(s.client.spent(&agent_pk(&s.env, &capped), &s.usdc), 30_0000000);
}

#[test]
fn recipients_allowlist_is_enforced() {
    let s = setup();
    let shop = Address::generate(&s.env);
    let payroll = Address::generate(&s.env);
    let stranger = Address::generate(&s.env);
    let picky = SigningKey::from_bytes(&[7; 32]);
    grant(&s, &picky, policy(&s.env, &s.usdc, LIMIT, 0, DAY, vec![&s.env, shop.clone(), payroll.clone()]));
    let pay_to = |byte: u8, to: Val| as_agent(&s, &picky, byte, vec![&s.env, transfer_to(&s.env, &s.usdc, &s.account, to, 1_0000000)]);
    assert_eq!(pay_to(60, shop.into_val(&s.env)), Ok(()));
    assert_eq!(pay_to(61, payroll.into_val(&s.env)), Ok(()));
    assert_eq!(pay_to(62, stranger.into_val(&s.env)), Err(Ok(Error::RecipientNotAllowed)));
    // A muxed address counts as its underlying account.
    let muxed_shop = MuxedAddress::new(shop.clone(), 42);
    assert_eq!(pay_to(63, muxed_shop.into_val(&s.env)), Ok(()));
    let muxed_stranger = MuxedAddress::new(stranger.clone(), 42);
    assert_eq!(pay_to(64, muxed_stranger.into_val(&s.env)), Err(Ok(Error::RecipientNotAllowed)));
    // A `to` that isn't an address is refused.
    assert_eq!(pay_to(65, 7u32.into_val(&s.env)), Err(Ok(Error::RecipientNotAllowed)));
}

#[test]
fn empty_recipients_means_anyone() {
    let s = setup();
    let ctx = vec![&s.env, transfer_to(&s.env, &s.usdc, &s.account, MuxedAddress::generate(&s.env).into_val(&s.env), 1)];
    assert_eq!(as_agent(&s, &s.agent, 66, ctx), Ok(()));
}

// --- agents: windows anchored at the grant -----------------------------------

#[test]
fn window_rolls_over_one_period_after_the_grant_not_at_midnight() {
    let s = setup();
    // Grant made 100 s before a UTC midnight.
    let midnight = (NOW / DAY + 1) * DAY;
    let start = midnight - 100;
    s.env.ledger().set_timestamp(start);
    let daily = SigningKey::from_bytes(&[8; 32]);
    grant(&s, &daily, policy(&s.env, &s.usdc, LIMIT, 0, DAY, vec![&s.env]));
    let pay = |byte: u8, amount: i128| as_agent(&s, &daily, byte, vec![&s.env, transfer(&s.env, &s.usdc, &s.account, amount)]);
    assert_eq!(pay(70, LIMIT), Ok(()));
    // Midnight passes: still the same window.
    s.env.ledger().set_timestamp(midnight + 100);
    assert_eq!(pay(71, 1), Err(Ok(Error::LimitExceeded)));
    s.env.ledger().set_timestamp(start + DAY - 1);
    assert_eq!(pay(72, 1), Err(Ok(Error::LimitExceeded)));
    // Exactly one period after the grant, a fresh window.
    s.env.ledger().set_timestamp(start + DAY);
    assert_eq!(s.client.spent(&agent_pk(&s.env, &daily), &s.usdc), 0);
    assert_eq!(pay(73, LIMIT), Ok(()));
    assert_eq!(pay(74, 1), Err(Ok(Error::LimitExceeded)));
}

#[test]
fn short_periods_work_and_status_reports_the_window() {
    let s = setup();
    let hourly = SigningKey::from_bytes(&[9; 32]);
    grant(&s, &hourly, policy(&s.env, &s.usdc, 5_0000000, 0, 3_600, vec![&s.env]));
    let pay = |byte: u8, amount: i128| as_agent(&s, &hourly, byte, vec![&s.env, transfer(&s.env, &s.usdc, &s.account, amount)]);
    assert_eq!(pay(80, 5_0000000), Ok(()));
    s.env.ledger().set_timestamp(NOW + 2 * 3_600 + 10);
    assert_eq!(pay(81, 2_0000000), Ok(()));
    let status = s.client.agent_status(&agent_pk(&s.env, &hourly)).unwrap();
    assert_eq!(status.grant.start, NOW);
    assert_eq!(status.window_start, NOW + 2 * 3_600);
    assert_eq!(status.window_end, NOW + 3 * 3_600);
    assert_eq!(status.now, NOW + 2 * 3_600 + 10);
    assert_eq!(status.spent.get(s.usdc.clone()), Some(2_0000000));
    assert_eq!(status.epoch, 0);
    assert_eq!(status.grant.epoch, 0);
}

#[test]
fn replacing_a_grant_starts_a_fresh_window() {
    let s = setup();
    assert_eq!(spend(&s, 90, LIMIT), Ok(()));
    s.env.ledger().set_timestamp(NOW + 3_000);
    grant(&s, &s.agent, policy(&s.env, &s.usdc, LIMIT, 0, DAY, vec![&s.env]));
    assert_eq!(spent(&s), 0);
    assert_eq!(s.client.agent(&agent_pk(&s.env, &s.agent)).unwrap().start, NOW + 3_000);
    assert_eq!(spend(&s, 91, 1), Ok(()));
}

#[test]
fn expired_agent_is_rejected() {
    let s = setup();
    s.env.ledger().set_timestamp(NOW + 7 * DAY);
    assert_eq!(spend(&s, 33, 1), Err(Ok(Error::AgentExpired)));
}

#[test]
fn unknown_and_removed_agents_are_rejected() {
    let s = setup();
    let stranger = SigningKey::from_bytes(&[4; 32]);
    let ctx = vec![&s.env, transfer(&s.env, &s.usdc, &s.account, 1)];
    assert_eq!(as_agent(&s, &stranger, 34, ctx), Err(Ok(Error::UnknownAgent)));

    assert_eq!(spend(&s, 37, 1), Ok(()));
    s.env.mock_all_auths();
    s.client.remove_agent(&agent_pk(&s.env, &s.agent));
    s.env.set_auths(&[]);
    assert_eq!(spend(&s, 38, 1), Err(Ok(Error::UnknownAgent)));
    assert_eq!(spent(&s), 0);
    assert_eq!(s.client.agent_status(&agent_pk(&s.env, &s.agent)), None);
}

// --- kill switch ------------------------------------------------------------

#[test]
fn revoke_all_voids_every_existing_grant() {
    let s = setup();
    let second = SigningKey::from_bytes(&[10; 32]);
    grant(&s, &second, policy(&s.env, &s.eurc, LIMIT, 0, DAY, vec![&s.env]));
    assert_eq!(s.client.epoch(), 0);
    s.env.mock_all_auths();
    s.client.revoke_all();
    s.env.set_auths(&[]);
    assert_eq!(s.client.epoch(), 1);
    assert_eq!(spend(&s, 100, 1), Err(Ok(Error::AgentRevoked)));
    let ctx = vec![&s.env, transfer(&s.env, &s.eurc, &s.account, 1)];
    assert_eq!(as_agent(&s, &second, 101, ctx), Err(Ok(Error::AgentRevoked)));
    // A grant made after the kill switch works; re-granting a revoked key revives it.
    let fresh = SigningKey::from_bytes(&[11; 32]);
    grant(&s, &fresh, policy(&s.env, &s.usdc, LIMIT, 0, DAY, vec![&s.env]));
    let ctx = vec![&s.env, transfer(&s.env, &s.usdc, &s.account, 1)];
    assert_eq!(as_agent(&s, &fresh, 102, ctx), Ok(()));
    grant(&s, &s.agent, policy(&s.env, &s.usdc, LIMIT, 0, DAY, vec![&s.env]));
    assert_eq!(spend(&s, 103, 1), Ok(()));
}

#[test]
fn rotating_the_owner_also_revokes_agents() {
    let s = setup();
    let new_owner = BytesN::from_array(&s.env, OTHER_PK);
    s.env.mock_all_auths();
    s.client.rotate_owner(&new_owner, &BytesN::from_array(&s.env, OTHER_ROTATE));
    s.env.set_auths(&[]);
    assert_eq!(s.client.owner(), new_owner);
    assert_eq!(s.client.epoch(), 1);
    assert_eq!(spend(&s, 104, 1), Err(Ok(Error::AgentRevoked)));
    // The old owner's signature no longer verifies; the new owner's does.
    let sig = Signature::Owner(BytesN::from_array(&s.env, OWNER_SIG_PAYLOAD1));
    assert!(check(&s, &payload(&s.env, 1), sig.into_val(&s.env), vec![&s.env]).is_err());
    let sig = Signature::Owner(BytesN::from_array(&s.env, OTHER_SIG_PAYLOAD1));
    assert_eq!(check(&s, &payload(&s.env, 1), sig.into_val(&s.env), vec![&s.env]), Ok(()));
}

#[test]
fn rotating_needs_a_proof_from_the_new_key() {
    let s = setup();
    let new_owner = BytesN::from_array(&s.env, OTHER_PK);
    s.env.mock_all_auths();
    // Signed by the current owner instead of the new key.
    assert!(s.client.try_rotate_owner(&new_owner, &BytesN::from_array(&s.env, OWNER_ROTATE)).is_err());
    // Signed by the new key, but over something else (an auth payload).
    assert!(s.client.try_rotate_owner(&new_owner, &BytesN::from_array(&s.env, OTHER_SIG_PAYLOAD1)).is_err());
    // A key nobody holds.
    assert!(s.client.try_rotate_owner(&BytesN::from_array(&s.env, &[1; 1312]), &BytesN::from_array(&s.env, OTHER_ROTATE)).is_err());
    s.env.set_auths(&[]);
    assert_eq!(s.client.owner(), BytesN::from_array(&s.env, OWNER_PK));
    assert_eq!(s.client.epoch(), 0);
}

#[test]
fn using_the_account_keeps_it_from_being_archived() {
    let s = setup();
    let ttl = || s.env.as_contract(&s.account, || s.env.storage().instance().get_ttl());
    // Creating it gives about 90 days; near the end of those, one authorization
    // renews them.
    assert_eq!(ttl(), 17_280 * 90);
    let start = s.env.ledger().sequence();
    s.env.ledger().set_sequence_number(start + ttl() - 10);
    assert!(ttl() < 17_280 * 30);
    assert_eq!(spend(&s, 105, 1), Ok(()));
    assert_eq!(ttl(), 17_280 * 90);
}

// --- self-removal -----------------------------------------------------------

#[test]
fn agent_may_remove_itself() {
    let s = setup();
    let me = agent_pk(&s.env, &s.agent);
    let ctx = vec![&s.env, call(&s.env, &s.account, "remove_agent", vec![&s.env, me.into_val(&s.env)])];
    assert_eq!(as_agent(&s, &s.agent, 110, ctx), Ok(()));
    // Together with a payment in the same authorization.
    let ctx = vec![
        &s.env,
        transfer(&s.env, &s.usdc, &s.account, 1),
        call(&s.env, &s.account, "remove_agent", vec![&s.env, me.into_val(&s.env)]),
    ];
    assert_eq!(as_agent(&s, &s.agent, 111, ctx), Ok(()));
}

#[test]
fn agent_may_not_remove_another_agent() {
    let s = setup();
    let other = SigningKey::from_bytes(&[12; 32]);
    grant(&s, &other, policy(&s.env, &s.usdc, LIMIT, 0, DAY, vec![&s.env]));
    let them = agent_pk(&s.env, &other);
    let me = agent_pk(&s.env, &s.agent);
    let cases = [
        vec![&s.env, them.into_val(&s.env)],
        vec![&s.env],
        vec![&s.env, me.into_val(&s.env), them.into_val(&s.env)],
        vec![&s.env, 1u32.into_val(&s.env)],
    ];
    for args in cases {
        let ctx = vec![&s.env, call(&s.env, &s.account, "remove_agent", args)];
        assert_eq!(as_agent(&s, &s.agent, 112, ctx), Err(Ok(Error::NotAllowed)));
    }
    // Nor remove itself from a different account that delegated to this one.
    let elsewhere = Address::generate(&s.env);
    let ctx = vec![&s.env, call(&s.env, &elsewhere, "remove_agent", vec![&s.env, me.into_val(&s.env)])];
    assert_eq!(as_agent(&s, &s.agent, 113, ctx), Err(Ok(Error::NotAllowed)));
}

#[test]
fn revoked_agent_cannot_remove_itself_either() {
    let s = setup();
    s.env.mock_all_auths();
    s.client.revoke_all();
    s.env.set_auths(&[]);
    let me = agent_pk(&s.env, &s.agent);
    let ctx = vec![&s.env, call(&s.env, &s.account, "remove_agent", vec![&s.env, me.into_val(&s.env)])];
    assert_eq!(as_agent(&s, &s.agent, 114, ctx), Err(Ok(Error::AgentRevoked)));
}

// --- administration --------------------------------------------------------

#[test]
fn invalid_agent_policies_are_rejected() {
    let s = setup();
    s.env.mock_all_auths();
    let key = agent_pk(&s.env, &SigningKey::from_bytes(&[5; 32]));
    let e = &s.env;
    let ok = policy(e, &s.usdc, LIMIT, 0, DAY, vec![e]);
    let nine: Vec<Address> = Vec::from_iter(e, (0..9).map(|_| Address::generate(e)));
    let mut many_tokens = Map::new(e);
    for _ in 0..9 {
        many_tokens.set(Address::generate(e), TokenLimit { limit: 1, max_per_tx: 0 });
    }
    let cases = [
        AgentPolicy { limits: map![e], ..ok.clone() },
        AgentPolicy { limits: many_tokens, ..ok.clone() },
        AgentPolicy { expires_at: NOW, ..ok.clone() },
        AgentPolicy { period: 0, ..ok.clone() },
        AgentPolicy { period: MIN_PERIOD - 1, ..ok.clone() },
        AgentPolicy { period: MAX_PERIOD + 1, ..ok.clone() },
        AgentPolicy { recipients: nine, ..ok.clone() },
        policy(e, &s.usdc, 0, 0, DAY, vec![e]),
        policy(e, &s.usdc, LIMIT, -1, DAY, vec![e]),
        policy(e, &s.usdc, LIMIT, LIMIT + 1, DAY, vec![e]),
        // The account itself is not a token.
        policy(e, &s.account, LIMIT, 0, DAY, vec![e]),
    ];
    for (i, p) in cases.into_iter().enumerate() {
        let err = s.client.try_add_agent(&key, &p).unwrap_err().unwrap();
        assert_eq!(err, Error::InvalidAgent.into(), "case {i}");
    }
    // Boundaries are accepted.
    s.client.add_agent(&key, &AgentPolicy { period: MIN_PERIOD, ..ok.clone() });
    s.client.add_agent(&key, &AgentPolicy { period: MAX_PERIOD, ..ok.clone() });
    s.client.add_agent(&key, &policy(e, &s.usdc, LIMIT, LIMIT, DAY, vec![e]));
}

#[test]
fn administration_requires_the_account_itself() {
    let s = setup();
    let key = agent_pk(&s.env, &SigningKey::from_bytes(&[5; 32]));
    let p = policy(&s.env, &s.usdc, LIMIT, 0, DAY, vec![&s.env]);
    assert!(s.client.try_add_agent(&key, &p).is_err());
    assert!(s.client.try_remove_agent(&agent_pk(&s.env, &s.agent)).is_err());
    assert!(s.client
        .try_rotate_owner(&BytesN::from_array(&s.env, OTHER_PK), &BytesN::from_array(&s.env, OTHER_ROTATE))
        .is_err());
    assert!(s.client.try_revoke_all().is_err());
}

#[test]
fn agent_grant_is_readable() {
    let s = setup();
    let g = s.client.agent(&agent_pk(&s.env, &s.agent)).unwrap();
    assert_eq!(g.policy.limits.get(s.usdc.clone()), Some(TokenLimit { limit: LIMIT, max_per_tx: 0 }));
    assert_eq!(g.policy.expires_at, NOW + 7 * DAY);
    assert_eq!(g.policy.period, DAY);
    assert_eq!(g.start, NOW);
    assert_eq!(g.epoch, 0);
    assert_eq!(s.client.version(), 4);
}

// --- swaps through the owner's router (v4) ------------------------------------

struct Route {
    router: Address,
    pool: Address,
}

/// The owner names a router and one pool (auth mocked).
fn allow_swaps(s: &Setup) -> Route {
    let route = Route { router: Address::generate(&s.env), pool: Address::generate(&s.env) };
    s.env.mock_all_auths();
    s.client.set_swaps(&route.router, &vec![&s.env, route.pool.clone()]);
    s.env.set_auths(&[]);
    route
}

/// router.swap(trader, sell, pools, amount_in, min_out, to)
fn swap(env: &Env, router: &Address, trader: &Address, sell: &Address, pools: Vec<Address>, amount: i128, to: &Address) -> Context {
    call(
        env,
        router,
        "swap",
        vec![env, trader.into_val(env), sell.into_val(env), pools.into_val(env), amount.into_val(env), 1i128.into_val(env), to.into_val(env)],
    )
}

/// The swap and the router's pull of what it sells, as the auth tree presents them.
fn swap_and_pull(s: &Setup, r: &Route, amount: i128, to: &Address) -> Vec<Context> {
    vec![
        &s.env,
        swap(&s.env, &r.router, &s.account, &s.usdc, vec![&s.env, r.pool.clone()], amount, to),
        transfer_to(&s.env, &s.usdc, &s.account, r.router.into_val(&s.env), amount),
    ]
}

#[test]
fn agents_cannot_swap_until_the_owner_names_a_router() {
    let s = setup();
    let r = Route { router: Address::generate(&s.env), pool: Address::generate(&s.env) };
    assert_eq!(as_agent(&s, &s.agent, 40, swap_and_pull(&s, &r, 10_0000000, &s.account)), Err(Ok(Error::NotAllowed)));
    assert_eq!(s.client.swaps(), None);
    assert_eq!(s.client.version(), 4);
}

#[test]
fn a_swap_counts_what_it_sells_once_and_allows_the_routers_pull() {
    let s = setup();
    let r = allow_swaps(&s);
    assert_eq!(as_agent(&s, &s.agent, 41, swap_and_pull(&s, &r, 10_0000000, &s.account)), Ok(()));
    assert_eq!(spent(&s), 10_0000000, "the pull is the swap's own, not a second payment");
    assert_eq!(s.client.swaps(), Some(SwapRoute { router: r.router.clone(), pools: vec![&s.env, r.pool.clone()] }));
}

#[test]
fn a_swap_is_held_to_the_limit_and_the_per_payment_cap() {
    let s = setup();
    let r = allow_swaps(&s);
    assert_eq!(as_agent(&s, &s.agent, 42, swap_and_pull(&s, &r, LIMIT + 1, &s.account)), Err(Ok(Error::LimitExceeded)));
    grant(&s, &s.agent, policy(&s.env, &s.usdc, LIMIT, 5_0000000, DAY, vec![&s.env]));
    assert_eq!(as_agent(&s, &s.agent, 43, swap_and_pull(&s, &r, 6_0000000, &s.account)), Err(Ok(Error::PerTxLimitExceeded)));
    assert_eq!(as_agent(&s, &s.agent, 44, swap_and_pull(&s, &r, 5_0000000, &s.account)), Ok(()));
}

#[test]
fn a_swap_may_name_only_the_owners_pools() {
    let s = setup();
    let r = allow_swaps(&s);
    let rogue = Address::generate(&s.env);
    let ctx = vec![&s.env, swap(&s.env, &r.router, &s.account, &s.usdc, vec![&s.env, r.pool.clone(), rogue], 1_0000000, &s.account)];
    assert_eq!(as_agent(&s, &s.agent, 45, ctx), Err(Ok(Error::PoolNotAllowed)));
    let none = vec![&s.env, swap(&s.env, &r.router, &s.account, &s.usdc, vec![&s.env], 1_0000000, &s.account)];
    assert_eq!(as_agent(&s, &s.agent, 46, none), Err(Ok(Error::PoolNotAllowed)));
    // Another contract's `swap` is just another call an agent may not sign.
    let elsewhere = vec![&s.env, swap(&s.env, &Address::generate(&s.env), &s.account, &s.usdc, vec![&s.env, r.pool.clone()], 1_0000000, &s.account)];
    assert_eq!(as_agent(&s, &s.agent, 47, elsewhere), Err(Ok(Error::NotAllowed)));
}

#[test]
fn a_swap_sells_only_this_accounts_granted_coins() {
    let s = setup();
    let r = allow_swaps(&s);
    let other = Address::generate(&s.env);
    let theirs = vec![&s.env, swap(&s.env, &r.router, &other, &s.usdc, vec![&s.env, r.pool.clone()], 1_0000000, &s.account)];
    assert_eq!(as_agent(&s, &s.agent, 48, theirs), Err(Ok(Error::NotOwnFunds)));
    let eurc = vec![&s.env, swap(&s.env, &r.router, &s.account, &s.eurc, vec![&s.env, r.pool.clone()], 1_0000000, &s.account)];
    assert_eq!(as_agent(&s, &s.agent, 49, eurc), Err(Ok(Error::TokenNotAllowed)));
}

#[test]
fn what_a_swap_buys_goes_to_the_account_or_a_listed_recipient() {
    let s = setup();
    let supplier = Address::generate(&s.env);
    grant(&s, &s.agent, policy(&s.env, &s.usdc, LIMIT, 0, DAY, vec![&s.env, supplier.clone()]));
    let r = allow_swaps(&s);
    assert_eq!(as_agent(&s, &s.agent, 50, swap_and_pull(&s, &r, 1_0000000, &supplier)), Ok(()));
    assert_eq!(as_agent(&s, &s.agent, 51, swap_and_pull(&s, &r, 1_0000000, &s.account)), Ok(()));
    let stranger = Address::generate(&s.env);
    assert_eq!(as_agent(&s, &s.agent, 52, swap_and_pull(&s, &r, 1_0000000, &stranger)), Err(Ok(Error::RecipientNotAllowed)));
}

#[test]
fn a_pull_without_its_swap_or_a_second_pull_is_an_ordinary_payment() {
    let s = setup();
    let r = allow_swaps(&s);
    // With no recipient list, a bare payment to the router is allowed, and counted.
    let bare = vec![&s.env, transfer_to(&s.env, &s.usdc, &s.account, r.router.into_val(&s.env), 2_0000000)];
    assert_eq!(as_agent(&s, &s.agent, 53, bare), Ok(()));
    assert_eq!(spent(&s), 2_0000000);
    let mut twice = swap_and_pull(&s, &r, 3_0000000, &s.account);
    twice.push_back(transfer_to(&s.env, &s.usdc, &s.account, r.router.into_val(&s.env), 3_0000000));
    assert_eq!(as_agent(&s, &s.agent, 54, twice), Ok(()));
    assert_eq!(spent(&s), 2_0000000 + 3_0000000 + 3_0000000, "only one pull rides on the swap");
    // With a recipient list, a bare pull isn't a payment the agent may make.
    let supplier = Address::generate(&s.env);
    grant(&s, &s.agent, policy(&s.env, &s.usdc, LIMIT, 0, DAY, vec![&s.env, supplier]));
    let bare = vec![&s.env, transfer_to(&s.env, &s.usdc, &s.account, r.router.into_val(&s.env), 1_0000000)];
    assert_eq!(as_agent(&s, &s.agent, 55, bare), Err(Ok(Error::RecipientNotAllowed)));
}

#[test]
fn only_the_owner_sets_swaps_and_the_route_is_checked() {
    let s = setup();
    let router = Address::generate(&s.env);
    let pool = Address::generate(&s.env);
    assert!(s.client.try_set_swaps(&router, &vec![&s.env, pool.clone()]).is_err(), "needs the owner's authorization");
    s.env.mock_all_auths();
    assert_eq!(s.client.try_set_swaps(&router, &vec![&s.env, router.clone()]), Err(Ok(Error::InvalidSwaps.into())));
    let mut many = vec![&s.env];
    for _ in 0..=MAX_SWAP_POOLS {
        many.push_back(Address::generate(&s.env));
    }
    assert_eq!(s.client.try_set_swaps(&router, &many), Err(Ok(Error::InvalidSwaps.into())));
    s.client.set_swaps(&router, &vec![&s.env, pool]);
    assert!(s.client.swaps().is_some());
    s.client.set_swaps(&router, &vec![&s.env]);
    assert_eq!(s.client.swaps(), None, "no pools: agents can't swap");
}
