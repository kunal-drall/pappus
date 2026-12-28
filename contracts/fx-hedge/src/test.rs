extern crate std;

use super::*;
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short,
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    Address, Env, Symbol,
};

const NOW: u64 = 1_800_000_000; // a multiple of the oracle's 300 s resolution
const ONE: i128 = 100_000_000_000_000; // 1.0 at 14 decimals
const USDC: i128 = 10_000_000; // one unit in stroops
const DAYS_30: u64 = 30 * 86_400;

/// SEP-40 oracle for tests: a latest price per currency and recorded prices by time.
#[contract]
pub struct MockOracle;

#[contracttype]
#[derive(Clone)]
enum MockKey {
    Last(Symbol),
    At(Symbol, u64),
}

#[contractimpl]
impl MockOracle {
    pub fn set_last(env: Env, symbol: Symbol, price: i128, timestamp: u64) {
        env.storage().instance().set(&MockKey::Last(symbol), &PriceData { price, timestamp });
    }

    pub fn set_at(env: Env, symbol: Symbol, timestamp: u64, price: i128) {
        env.storage().instance().set(&MockKey::At(symbol, timestamp), &PriceData { price, timestamp });
    }

    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        match asset {
            Asset::Other(symbol) => env.storage().instance().get(&MockKey::Last(symbol)),
            Asset::Stellar(_) => None,
        }
    }

    pub fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData> {
        match asset {
            Asset::Other(symbol) => env.storage().instance().get(&MockKey::At(symbol, timestamp)),
            Asset::Stellar(_) => None,
        }
    }

    pub fn decimals(_env: Env) -> u32 {
        14
    }

    pub fn resolution(_env: Env) -> u32 {
        300
    }
}

fn ars() -> Symbol {
    symbol_short!("ARS")
}

/// The oracle's price of one unit of the currency in dollars, for a rate of `per_usd` units per dollar.
fn price_for(per_usd: i128) -> i128 {
    ONE / per_usd
}

fn policy() -> Policy {
    Policy { min_tenor: 600, max_tenor: 120 * 86_400, max_age: 900, min_cap_bps: 500, max_cap_bps: 5_000 }
}

fn ars_market() -> Market {
    Market { carry_bps: 3_000, spread_bps: 50, min_notional: 10 * USDC, max_notional: 50_000 * USDC, active: true }
}

struct Setup<'a> {
    env: Env,
    hedge: FxHedgeClient<'a>,
    oracle: MockOracleClient<'a>,
    token: TokenClient<'a>,
    business: Address,
}

fn setup() -> Setup<'static> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(NOW);
    let oracle_id = env.register(MockOracle, ());
    let oracle = MockOracleClient::new(&env, &oracle_id);
    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
    // Revocable, as USDC is, so tests can freeze an account.
    sac.issuer().set_flag(soroban_sdk::testutils::IssuerFlags::RevocableFlag);
    let admin = Address::generate(&env);
    let business = Address::generate(&env);
    let minter = StellarAssetClient::new(&env, &sac.address());
    minter.mint(&admin, &(100_000 * USDC));
    minter.mint(&business, &(10_000 * USDC));
    let id = env.register(FxHedge, (admin.clone(), sac.address(), oracle_id, policy()));
    let hedge = FxHedgeClient::new(&env, &id);
    hedge.set_market(&ars(), &ars_market());
    hedge.fund(&(20_000 * USDC));
    oracle.set_last(&ars(), &price_for(1_600), &(NOW - 60));
    Setup { token: TokenClient::new(&env, &sac.address()), env, hedge, oracle, business }
}

/// Opens a 30-day, 1,000 USDC hedge with a 20% cap at the quoted rate.
fn open(s: &Setup, side: Side) -> (u64, Quote) {
    let q = s.hedge.quote(&ars(), &side, &(1_000 * USDC), &DAYS_30, &2_000);
    let id = s.hedge.open(&s.business, &ars(), &side, &(1_000 * USDC), &DAYS_30, &2_000, &q.rate);
    (id, q)
}

fn mature_at(s: &Setup, maturity: u64, per_usd: i128) {
    s.env.ledger().set_timestamp(maturity + 120);
    s.oracle.set_at(&ars(), &maturity, &price_for(per_usd));
    s.oracle.set_last(&ars(), &price_for(per_usd), &maturity);
}

fn assert_conserved(s: &Setup) {
    let pool = s.hedge.pool();
    assert_eq!(s.token.balance(&s.hedge.address), pool.free + pool.reserved + pool.collateral + pool.owed);
}

#[test]
fn quotes_spot_carried_to_maturity_with_the_spread_against_the_business() {
    let s = setup();
    let buy = s.hedge.quote(&ars(), &Side::BuyUsd, &(1_000 * USDC), &DAYS_30, &2_000);
    let sell = s.hedge.quote(&ars(), &Side::SellUsd, &(1_000 * USDC), &DAYS_30, &2_000);

    assert_eq!(buy.spot, 1_600 * ONE);
    assert_eq!(buy.spot_at, NOW - 60);
    // 30% a year for 30 days: 1600 * (1 + 0.3 * 30 / 365) = 1639.4520547...
    assert_eq!(buy.forward, 1_600 * ONE + 1_600 * ONE * 3_000 * DAYS_30 as i128 / (BPS * YEAR));
    assert!(buy.forward > 1_639_452 * ONE / 1_000 && buy.forward < 1_639_453 * ONE / 1_000);
    assert_eq!(buy.rate, buy.forward + buy.forward * 50 / BPS);
    assert_eq!(sell.rate, sell.forward - sell.forward * 50 / BPS);
    assert_eq!(buy.margin, 200 * USDC);
    assert_eq!(buy.maturity, NOW + DAYS_30);
}

#[test]
fn maturity_is_aligned_up_to_the_oracle_resolution() {
    let s = setup();
    let q = s.hedge.quote(&ars(), &Side::BuyUsd, &(100 * USDC), &601, &1_000);
    assert_eq!(q.maturity, NOW + 900);
}

#[test]
fn opening_takes_the_margin_and_reserves_as_much_from_the_pool() {
    let s = setup();
    let q = s.hedge.quote(&ars(), &Side::BuyUsd, &(1_000 * USDC), &DAYS_30, &2_000);
    let id = s.hedge.open(&s.business, &ars(), &Side::BuyUsd, &(1_000 * USDC), &DAYS_30, &2_000, &q.rate);
    // The business authorised the call (and with it the margin transfer).
    assert!(s.env.auths().iter().any(|(who, _)| *who == s.business));

    assert_eq!(id, 1);
    assert_eq!(s.token.balance(&s.business), 9_800 * USDC);
    let pool = s.hedge.pool();
    assert_eq!(pool, Pool { free: 19_800 * USDC, reserved: 200 * USDC, collateral: 200 * USDC, owed: 0 });
    assert_conserved(&s);

    let h = s.hedge.hedge(&id).unwrap();
    assert_eq!(h.owner, s.business);
    assert_eq!(h.rate, q.rate);
    assert_eq!(h.status, Status::Open);
    assert_eq!(h.maturity, NOW + DAYS_30);
    let listed = s.hedge.hedges_of(&s.business);
    assert_eq!(listed.len(), 1);
    assert_eq!(listed.get(0).unwrap().id, 1);
}

#[test]
fn an_importer_is_paid_when_the_currency_weakens() {
    let s = setup();
    let (id, q) = open(&s, Side::BuyUsd);
    mature_at(&s, q.maturity, 1_800);

    let h = s.hedge.settle(&id);
    // 1,800 per dollar is not exact at 14 decimals; the fixing is the oracle price inverted.
    assert_eq!(h.fixing, to_rate(&s.env, 14, price_for(1_800)));
    assert!((h.fixing - 1_800 * ONE).abs() < ONE / 1_000_000);
    let expected = (1_000 * USDC * (h.fixing - q.rate)).div_euclid(h.fixing);
    assert_eq!(h.status, Status::Settled);
    assert_eq!(h.payout, expected);
    assert!(expected > 84 * USDC && expected < 85 * USDC);
    assert_eq!(s.token.balance(&s.business), 10_000 * USDC + expected);
    assert_eq!(s.hedge.pool(), Pool { free: 20_000 * USDC - expected, reserved: 0, collateral: 0, owed: 0 });
    assert_conserved(&s);
}

#[test]
fn an_importer_pays_when_the_currency_strengthens() {
    let s = setup();
    let (id, q) = open(&s, Side::BuyUsd);
    mature_at(&s, q.maturity, 1_500);

    let h = s.hedge.settle(&id);
    assert!(h.payout < -98 * USDC && h.payout > -99 * USDC);
    assert_eq!(s.token.balance(&s.business), 10_000 * USDC + h.payout);
    assert_eq!(s.hedge.pool().free, 20_000 * USDC - h.payout);
    assert_conserved(&s);
}

#[test]
fn an_exporter_is_paid_when_the_currency_strengthens() {
    let s = setup();
    let (id, q) = open(&s, Side::SellUsd);
    mature_at(&s, q.maturity, 1_500);

    let h = s.hedge.settle(&id);
    assert_eq!(h.payout, (1_000 * USDC * (q.rate - h.fixing)).div_euclid(h.fixing));
    assert!(h.payout > 87 * USDC && h.payout < 88 * USDC);
    assert_conserved(&s);
}

#[test]
fn a_move_past_the_cap_pays_the_margin_and_no_more() {
    let s = setup();
    let (id, q) = open(&s, Side::BuyUsd);
    mature_at(&s, q.maturity, 3_200);

    let h = s.hedge.settle(&id);
    assert_eq!(h.payout, 200 * USDC);
    assert_eq!(s.token.balance(&s.business), 10_200 * USDC);
    assert_eq!(s.hedge.pool().free, 19_800 * USDC);
    assert_conserved(&s);
}

#[test]
fn settling_waits_for_maturity_and_for_the_fixing() {
    let s = setup();
    let (id, q) = open(&s, Side::BuyUsd);

    assert_eq!(s.hedge.try_settle(&id).unwrap_err().unwrap(), Error::NotMatured.into());
    s.env.ledger().set_timestamp(q.maturity + 10);
    assert_eq!(s.hedge.try_settle(&id).unwrap_err().unwrap(), Error::NotFixedYet.into());

    mature_at(&s, q.maturity, 1_700);
    s.hedge.settle(&id);
    assert_eq!(s.hedge.try_settle(&id).unwrap_err().unwrap(), Error::HedgeClosed.into());
    assert_eq!(s.hedge.try_settle(&99).unwrap_err().unwrap(), Error::HedgeNotFound.into());
}

#[test]
fn a_hedge_whose_fixing_is_gone_is_voided_and_both_margins_return() {
    let s = setup();
    let (id, q) = open(&s, Side::BuyUsd);
    // The oracle has moved on and no longer has the record for the maturity.
    s.env.ledger().set_timestamp(q.maturity + 86_400 * 2);
    s.oracle.set_last(&ars(), &price_for(2_400), &(q.maturity + 86_400 * 2 - 60));

    let h = s.hedge.settle(&id);
    assert_eq!(h.status, Status::Voided);
    assert_eq!(h.payout, 0);
    assert_eq!(s.token.balance(&s.business), 10_000 * USDC);
    assert_eq!(s.hedge.pool(), Pool { free: 20_000 * USDC, reserved: 0, collateral: 0, owed: 0 });
    assert_conserved(&s);
}

#[test]
fn opening_refuses_a_rate_worse_than_the_limit() {
    let s = setup();
    for side in [Side::BuyUsd, Side::SellUsd] {
        let q = s.hedge.quote(&ars(), &side, &(1_000 * USDC), &DAYS_30, &2_000);
        let worse = if side == Side::BuyUsd { q.rate - 1 } else { q.rate + 1 };
        let err = s.hedge.try_open(&s.business, &ars(), &side, &(1_000 * USDC), &DAYS_30, &2_000, &worse);
        assert_eq!(err.unwrap_err().unwrap(), Error::RateMoved.into());
    }
    assert_eq!(s.token.balance(&s.business), 10_000 * USDC);
}

#[test]
fn opening_refuses_bad_terms_and_a_stale_price() {
    let s = setup();
    let b = &s.business;
    let big = i128::MAX / 4;
    let cases = [
        (s.hedge.try_open(b, &ars(), &Side::BuyUsd, &(5 * USDC), &DAYS_30, &2_000, &big), Error::InvalidAmount),
        (s.hedge.try_open(b, &ars(), &Side::BuyUsd, &(1_000 * USDC), &60, &2_000, &big), Error::InvalidTenor),
        (s.hedge.try_open(b, &ars(), &Side::BuyUsd, &(1_000 * USDC), &DAYS_30, &100, &big), Error::InvalidCap),
        (s.hedge.try_open(b, &symbol_short!("BRL"), &Side::BuyUsd, &(1_000 * USDC), &DAYS_30, &2_000, &big), Error::MarketNotFound),
    ];
    for (result, want) in cases {
        assert_eq!(result.unwrap_err().unwrap(), want.into());
    }

    s.oracle.set_last(&ars(), &price_for(1_600), &(NOW - 901));
    let stale = s.hedge.try_open(b, &ars(), &Side::BuyUsd, &(1_000 * USDC), &DAYS_30, &2_000, &big);
    assert_eq!(stale.unwrap_err().unwrap(), Error::StalePrice.into());

    s.hedge.set_market(&ars(), &Market { active: false, ..ars_market() });
    let closed = s.hedge.try_quote(&ars(), &Side::BuyUsd, &(1_000 * USDC), &DAYS_30, &2_000);
    assert_eq!(closed.unwrap_err().unwrap(), Error::MarketClosed.into());
}

#[test]
fn the_operator_withdraws_only_free_liquidity() {
    let s = setup();
    let (id, q) = open(&s, Side::BuyUsd);
    let operator = Address::generate(&s.env);

    let free = s.hedge.pool().free;
    assert_eq!(s.hedge.try_withdraw(&(free + 1), &operator).unwrap_err().unwrap(), Error::InsufficientFree.into());
    s.hedge.withdraw(&free, &operator);
    assert_eq!(s.token.balance(&operator), free);

    // A new hedge can't be opened without free liquidity, but the open one still settles in full.
    let err = s.hedge.try_open(&s.business, &ars(), &Side::BuyUsd, &(1_000 * USDC), &DAYS_30, &2_000, &(i128::MAX / 4));
    assert_eq!(err.unwrap_err().unwrap(), Error::PoolExhausted.into());
    mature_at(&s, q.maturity, 3_200);
    assert_eq!(s.hedge.settle(&id).payout, 200 * USDC);
    assert_eq!(s.token.balance(&s.business), 10_200 * USDC);
    assert_conserved(&s);
}

#[test]
fn the_owner_list_keeps_the_newest_hedges_first() {
    let s = setup();
    for _ in 0..3 {
        open(&s, Side::BuyUsd);
    }
    let ids: std::vec::Vec<u64> = s.hedge.hedges_of(&s.business).iter().map(|h| h.id).collect();
    assert_eq!(ids, [3, 2, 1]);
    assert_eq!(s.hedge.currencies().len(), 1);
}

#[test]
fn markets_and_policies_are_validated() {
    let s = setup();
    let bad_markets = [
        Market { carry_bps: MAX_CARRY_BPS + 1, ..ars_market() },
        Market { spread_bps: MAX_SPREAD_BPS + 1, ..ars_market() },
        Market { min_notional: 0, ..ars_market() },
        Market { min_notional: 10 * USDC, max_notional: 5 * USDC, ..ars_market() },
    ];
    for m in bad_markets {
        assert_eq!(s.hedge.try_set_market(&ars(), &m).unwrap_err().unwrap(), Error::InvalidMarket.into());
    }
    let bad = Policy { min_cap_bps: 6_000, ..policy() };
    assert_eq!(s.hedge.try_set_policy(&bad).unwrap_err().unwrap(), Error::InvalidPolicy.into());
}

#[test]
fn settlement_rounds_toward_the_pool() {
    assert_eq!(settlement(Side::BuyUsd, 1, 4, 3, 100), -1); // -1/3 rounds down to -1
    assert_eq!(settlement(Side::BuyUsd, 1, 2, 3, 100), 0); // 1/3 rounds down to 0
    assert_eq!(settlement(Side::SellUsd, 10, 4, 2, 3), 3); // 10 capped at the margin
}

#[test]
fn an_owner_who_cannot_receive_still_gets_settled_and_claims_later() {
    let s = setup();
    let (id, q) = open(&s, Side::BuyUsd);
    let sac = StellarAssetClient::new(&s.env, &s.token.address);
    // The business blocks receipt (as removing its trustline would) and lets the hedge mature.
    sac.set_authorized(&s.business, &false);
    mature_at(&s, q.maturity, 1_700);
    let h = s.hedge.settle(&id);
    assert_eq!(h.status, Status::Settled);
    assert_eq!(h.fixed_at, q.maturity);
    let owed = h.margin + h.payout;
    assert!(h.payout > 0);
    assert_eq!(s.hedge.claimable(&s.business), owed);
    assert_eq!(s.hedge.pool().owed, owed);
    assert_eq!(s.hedge.pool().reserved, 0);
    assert_conserved(&s);
    // Still blocked: the claim fails and nothing moves.
    assert!(s.hedge.try_claim(&s.business).is_err());
    sac.set_authorized(&s.business, &true);
    let before = s.token.balance(&s.business);
    assert_eq!(s.hedge.claim(&s.business), owed);
    assert_eq!(s.token.balance(&s.business), before + owed);
    assert_eq!(s.hedge.pool().owed, 0);
    assert_eq!(s.hedge.try_claim(&s.business).unwrap_err().unwrap(), Error::NothingToClaim.into());
    assert_conserved(&s);
}

#[test]
fn a_losing_owner_cannot_block_its_way_to_a_void() {
    let s = setup();
    let (id, q) = open(&s, Side::BuyUsd);
    StellarAssetClient::new(&s.env, &s.token.address).set_authorized(&s.business, &false);
    // The peso strengthened: the business owes part of its margin.
    mature_at(&s, q.maturity, 1_400);
    let h = s.hedge.settle(&id);
    assert_eq!(h.status, Status::Settled);
    assert!(h.payout < 0);
    // The pool kept what it is owed whether or not the business can receive the rest.
    assert_eq!(s.hedge.pool().free, 20_000 * USDC - h.payout);
    assert_eq!(s.hedge.claimable(&s.business), h.margin + h.payout);
    assert_conserved(&s);
}

#[test]
fn a_missing_fixing_falls_back_to_the_next_record() {
    let s = setup();
    let (id, q) = open(&s, Side::BuyUsd);
    let later = q.maturity + 600;
    s.env.ledger().set_timestamp(later + 30);
    // The oracle skipped the maturity and published 10 minutes later.
    s.oracle.set_last(&ars(), &price_for(1_700), &(q.maturity + 300));
    assert_eq!(s.hedge.try_settle(&id).unwrap_err().unwrap(), Error::NotFixedYet.into());
    s.oracle.set_at(&ars(), &later, &price_for(1_700));
    s.oracle.set_last(&ars(), &price_for(1_700), &later);
    let h = s.hedge.settle(&id);
    assert_eq!(h.status, Status::Settled);
    assert_eq!(h.fixed_at, later);
    assert_eq!(h.fixing, 10i128.pow(28) / price_for(1_700));
    assert_conserved(&s);
}

#[test]
fn the_operator_role_moves_only_when_accepted() {
    let s = setup();
    assert_eq!(s.hedge.count(), 0);
    open(&s, Side::BuyUsd);
    assert_eq!(s.hedge.count(), 1);
    let next = Address::generate(&s.env);
    let old = s.hedge.admin();
    assert_eq!(s.hedge.try_accept_admin().unwrap_err().unwrap(), Error::NoPendingAdmin.into());
    s.hedge.propose_admin(&next);
    assert_eq!(s.hedge.admin(), old);
    s.hedge.accept_admin();
    assert_eq!(s.hedge.admin(), next);
}

#[test]
fn dollars_sent_straight_to_the_contract_can_be_absorbed() {
    let s = setup();
    StellarAssetClient::new(&s.env, &s.token.address).mint(&s.hedge.address, &(5 * USDC));
    assert_eq!(s.hedge.absorb(), 5 * USDC);
    assert_eq!(s.hedge.pool().free, 20_005 * USDC);
    assert_eq!(s.hedge.absorb(), 0);
    assert_conserved(&s);
}

#[test]
fn a_carry_that_could_turn_the_forward_negative_is_refused() {
    let s = setup();
    let m = Market { carry_bps: -20_000, ..ars_market() }; // -200% a year over 120 days
    assert_eq!(s.hedge.try_set_market(&ars(), &m).unwrap_err().unwrap(), Error::InvalidMarket.into());
    let bad = Policy { max_tenor: MAX_TENOR + 1, ..policy() };
    assert_eq!(s.hedge.try_set_policy(&bad).unwrap_err().unwrap(), Error::InvalidPolicy.into());
}

#[test]
fn an_extreme_fixing_settles_at_the_cap_instead_of_overflowing() {
    assert_eq!(settlement(Side::BuyUsd, i128::MAX / 2, 1, i128::MAX / 4, 7), 7);
    assert_eq!(settlement(Side::SellUsd, i128::MAX / 2, 1, i128::MAX / 4, 7), -7);
}
