extern crate std;

use super::*;
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short,
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    Address, Env, Symbol,
};

/// Wednesday 2027-01-13 08:00 UTC: a weekday, and a multiple of the oracle's 300 s.
const NOW: u64 = 1_799_827_200;
const ONE: i128 = 100_000_000_000_000; // 1.0 at 14 decimals
const UNIT: i128 = 10_000_000; // one token in stroops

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
        env.storage().instance().set(&MockKey::Last(symbol.clone()), &PriceData { price, timestamp });
        env.storage().instance().set(&MockKey::At(symbol, timestamp), &PriceData { price, timestamp });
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

/// The oracle's price of one peso in dollars for a rate of `per_usd` pesos per dollar.
fn price_for(per_usd: i128) -> i128 {
    ONE / per_usd
}

fn config() -> Config {
    Config {
        spread_bps: 30,
        weekend_spread_bps: 100,
        max_age: 360,
        max_jump_bps: 300,
        limit_window: 5_000 * UNIT,
        limit_day: 20_000 * UNIT,
        active: true,
    }
}

struct Setup<'a> {
    env: Env,
    pool: FxPoolClient<'a>,
    oracle: MockOracleClient<'a>,
    usd: TokenClient<'a>,
    local: TokenClient<'a>,
    trader: Address,
    admin: Address,
}

fn setup() -> Setup<'static> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(NOW);
    let oracle_id = env.register(MockOracle, ());
    let oracle = MockOracleClient::new(&env, &oracle_id);
    let usd = env.register_stellar_asset_contract_v2(Address::generate(&env)).address();
    let local = env.register_stellar_asset_contract_v2(Address::generate(&env)).address();
    let admin = Address::generate(&env);
    let trader = Address::generate(&env);
    let id = env.register(FxPool, (admin.clone(), usd.clone(), local.clone(), ars(), oracle_id, config()));
    // Inventory: 10,000 dollars and 40 million pesos; the trader holds some of each.
    StellarAssetClient::new(&env, &usd).mint(&id, &(10_000 * UNIT));
    StellarAssetClient::new(&env, &local).mint(&id, &(40_000_000 * UNIT));
    StellarAssetClient::new(&env, &usd).mint(&trader, &(30_000 * UNIT));
    StellarAssetClient::new(&env, &local).mint(&trader, &(10_000_000 * UNIT));
    // Two records five minutes apart at 1,600 pesos per dollar.
    oracle.set_at(&ars(), &(NOW - 300), &price_for(1_600));
    oracle.set_last(&ars(), &price_for(1_600), &NOW);
    Setup {
        pool: FxPoolClient::new(&env, &id),
        oracle,
        usd: TokenClient::new(&env, &usd),
        local: TokenClient::new(&env, &local),
        env,
        trader,
        admin,
    }
}

fn err<T, E: core::fmt::Debug>(r: Result<T, Result<E, soroban_sdk::InvokeError>>) -> E {
    match r {
        Err(Ok(e)) => e,
        Err(Err(e)) => panic!("not a contract error: {e:?}"),
        Ok(_) => panic!("expected an error"),
    }
}

fn conserved(s: &Setup) -> i128 {
    s.usd.balance(&s.pool.address) + s.usd.balance(&s.trader)
}

#[test]
fn dollars_buy_pesos_at_the_oracle_rate_less_the_spread() {
    let s = setup();
    let q = s.pool.quote(&s.usd.address, &(100 * UNIT));
    assert_eq!(q.rate, 1_600 * ONE);
    assert_eq!(q.rate_at, NOW);
    assert_eq!(q.spread_bps, 30);
    // 100 dollars is 160,000 pesos; 0.3% of that is 480.
    assert_eq!(q.fee, 480 * UNIT);
    assert_eq!(q.amount_out, 159_520 * UNIT);
    let before = (s.usd.balance(&s.trader), s.local.balance(&s.trader));
    let out = s.pool.swap(&s.trader, &s.usd.address, &(100 * UNIT), &q.amount_out);
    assert_eq!(out, q.amount_out);
    assert_eq!(s.usd.balance(&s.trader), before.0 - 100 * UNIT);
    assert_eq!(s.local.balance(&s.trader), before.1 + q.amount_out);
    assert_eq!(s.pool.reserves().usd, 10_100 * UNIT);
}

#[test]
fn pesos_buy_dollars_and_rounding_favours_the_pool() {
    let s = setup();
    let q = s.pool.quote(&s.local.address, &(160_000 * UNIT));
    // 160,000 pesos is 100 dollars; the fee is 0.3 dollars.
    assert_eq!(q.amount_out, 99_7000000);
    assert_eq!(q.fee, 3000000);
    // One stroop of pesos is worth less than a stroop of dollars: nothing to give.
    assert_eq!(err(s.pool.try_quote(&s.local.address, &1)), Error::InvalidAmount.into());
    // An amount that doesn't divide evenly rounds the trader's side down.
    let (out, fee) = fill(false, 1_234_567, 1_600 * ONE, 30).unwrap();
    assert_eq!(out + fee, 1_234_567 / 1_600);
    assert!(fee * BPS >= (out + fee) * 30);
    let total = conserved(&s);
    s.pool.swap(&s.trader, &s.local.address, &(160_000 * UNIT), &q.amount_out);
    assert_eq!(conserved(&s), total);
}

#[test]
fn a_rate_that_moved_past_the_traders_minimum_is_refused() {
    let s = setup();
    let q = s.pool.quote(&s.usd.address, &(100 * UNIT));
    // The peso strengthens 1% before the trader's swap lands.
    s.env.ledger().set_timestamp(NOW + 300);
    s.oracle.set_last(&ars(), &price_for(1_584), &(NOW + 300));
    assert_eq!(err(s.pool.try_swap(&s.trader, &s.usd.address, &(100 * UNIT), &q.amount_out)), Error::SlippageExceeded.into());
}

#[test]
fn a_stale_price_stops_swaps() {
    let s = setup();
    s.env.ledger().set_timestamp(NOW + 361);
    assert_eq!(err(s.pool.try_quote(&s.usd.address, &UNIT)), Error::StalePrice.into());
    assert_eq!(err(s.pool.try_swap(&s.trader, &s.usd.address, &UNIT, &0)), Error::StalePrice.into());
}

#[test]
fn a_jump_between_oracle_records_trips_the_breaker_until_the_next_record_agrees() {
    let s = setup();
    // 1,600 to 1,700: a 6.25% jump, past the 3% breaker.
    s.env.ledger().set_timestamp(NOW + 300);
    s.oracle.set_last(&ars(), &price_for(1_700), &(NOW + 300));
    assert_eq!(err(s.pool.try_swap(&s.trader, &s.usd.address, &UNIT, &0)), Error::BreakerOpen.into());
    // The next record confirms the new level: swaps resume at it.
    s.env.ledger().set_timestamp(NOW + 600);
    s.oracle.set_last(&ars(), &price_for(1_710), &(NOW + 600));
    assert_eq!(s.pool.quote(&s.usd.address, &UNIT).rate, 10i128.pow(28) / price_for(1_710));
}

#[test]
fn a_missing_previous_record_keeps_the_breaker_open() {
    let s = setup();
    s.env.ledger().set_timestamp(NOW + 900);
    // The oracle skipped NOW + 600: nothing to compare NOW + 900 with.
    s.oracle.set_last(&ars(), &price_for(1_600), &(NOW + 900));
    assert_eq!(err(s.pool.try_quote(&s.usd.address, &UNIT)), Error::BreakerOpen.into());
}

#[test]
fn net_flow_is_capped_per_window_and_per_day() {
    let s = setup();
    s.pool.swap(&s.trader, &s.usd.address, &(4_000 * UNIT), &0);
    assert_eq!(err(s.pool.try_swap(&s.trader, &s.usd.address, &(1_001 * UNIT), &0)), Error::WindowLimit.into());
    // Flow the other way nets off: 1,000 dollars out brings the window to 3,000.
    s.pool.swap(&s.trader, &s.local.address, &(1_604_814 * UNIT), &0);
    assert!(s.pool.reserves().window.net < 3_000 * UNIT + UNIT);
    s.pool.swap(&s.trader, &s.usd.address, &(1_999 * UNIT), &0);
    // A new window opens five minutes later; the day keeps counting.
    for i in 1..4u64 {
        let t = NOW + 300 * i;
        s.env.ledger().set_timestamp(t);
        s.oracle.set_last(&ars(), &price_for(1_600), &t);
        assert_eq!(s.pool.reserves().window.net, 0);
        s.pool.swap(&s.trader, &s.usd.address, &(4_900 * UNIT), &0);
    }
    assert!(s.pool.reserves().day.net > 19_000 * UNIT);
    let t = NOW + 1_200;
    s.env.ledger().set_timestamp(t);
    s.oracle.set_last(&ars(), &price_for(1_600), &t);
    assert_eq!(err(s.pool.try_swap(&s.trader, &s.usd.address, &(1_000 * UNIT), &0)), Error::DailyLimit.into());
}

#[test]
fn the_pool_cannot_give_more_than_it_holds() {
    let s = setup();
    let big = Config { limit_window: 1_000_000 * UNIT, limit_day: 1_000_000 * UNIT, ..config() };
    s.pool.set_config(&big);
    StellarAssetClient::new(&s.env, &s.local.address).mint(&s.trader, &(100_000_000 * UNIT));
    // 20,000 dollars' worth of pesos against 10,000 dollars of inventory.
    assert_eq!(err(s.pool.try_swap(&s.trader, &s.local.address, &(32_000_000 * UNIT), &0)), Error::InsufficientLiquidity.into());
}

#[test]
fn weekends_stay_open_at_a_wider_spread() {
    assert!(!is_weekend(NOW));
    // Friday 2027-01-15: 20:59 is still the week, 21:00 is the weekend.
    let friday = NOW + 2 * DAY - 8 * 3600;
    assert!(!is_weekend(friday + 20 * 3600 + 3540));
    assert!(is_weekend(friday + 21 * 3600));
    // Sunday 20:59 is still the weekend; 21:00 the week again.
    let sunday = friday + 2 * DAY;
    assert!(is_weekend(sunday + 20 * 3600 + 3540));
    assert!(!is_weekend(sunday + 21 * 3600));

    let s = setup();
    let t = friday + 22 * 3600 - (friday + 22 * 3600) % 300;
    s.env.ledger().set_timestamp(t);
    s.oracle.set_at(&ars(), &(t - 300), &price_for(1_600));
    s.oracle.set_last(&ars(), &price_for(1_600), &t);
    let q = s.pool.quote(&s.usd.address, &(100 * UNIT));
    assert_eq!(q.spread_bps, 100);
    assert_eq!(q.amount_out, 158_400 * UNIT);
}

#[test]
fn a_paused_pool_quotes_but_does_not_swap() {
    let s = setup();
    s.pool.set_config(&Config { active: false, ..config() });
    s.pool.quote(&s.usd.address, &UNIT);
    assert_eq!(err(s.pool.try_swap(&s.trader, &s.usd.address, &UNIT, &0)), Error::PoolClosed.into());
}

#[test]
fn only_the_pairs_tokens_trade() {
    let s = setup();
    let other = s.env.register_stellar_asset_contract_v2(Address::generate(&s.env)).address();
    assert_eq!(err(s.pool.try_quote(&other, &UNIT)), Error::InvalidToken.into());
    assert_eq!(err(s.pool.try_swap(&s.trader, &other, &UNIT, &0)), Error::InvalidToken.into());
    assert_eq!(err(s.pool.try_withdraw(&other, &UNIT, &s.admin)), Error::InvalidToken.into());
    assert_eq!(err(s.pool.try_quote(&s.usd.address, &0)), Error::InvalidAmount.into());
    assert_eq!(err(s.pool.try_quote(&s.usd.address, &i128::MAX)), Error::InvalidAmount.into());
}

#[test]
fn the_operator_sets_terms_within_bounds_and_withdraws_inventory() {
    let s = setup();
    for bad in [
        Config { spread_bps: 501, weekend_spread_bps: 501, ..config() },
        Config { weekend_spread_bps: 10, ..config() },
        Config { max_age: 0, ..config() },
        Config { max_jump_bps: 0, ..config() },
        Config { limit_day: UNIT, ..config() },
    ] {
        assert_eq!(err(s.pool.try_set_config(&bad)), Error::InvalidConfig.into());
    }
    s.pool.withdraw(&s.usd.address, &(1_000 * UNIT), &s.admin);
    assert_eq!(s.usd.balance(&s.admin), 1_000 * UNIT);
    assert_eq!(s.pool.reserves().usd, 9_000 * UNIT);
}

#[test]
fn the_operator_role_moves_only_when_accepted() {
    let s = setup();
    let next = Address::generate(&s.env);
    assert_eq!(err(s.pool.try_accept_admin()), Error::NoPendingAdmin.into());
    s.pool.propose_admin(&next);
    assert_eq!(s.pool.admin(), s.admin);
    s.pool.accept_admin();
    assert_eq!(s.pool.admin(), next);
}

#[test]
#[should_panic]
fn a_pool_needs_two_different_tokens() {
    let env = Env::default();
    let oracle = env.register(MockOracle, ());
    let usd = env.register_stellar_asset_contract_v2(Address::generate(&env)).address();
    env.register(FxPool, (Address::generate(&env), usd.clone(), usd, ars(), oracle, config()));
}
