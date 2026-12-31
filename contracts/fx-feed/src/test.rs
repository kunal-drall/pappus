extern crate std;

use super::*;
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short,
    testutils::{Address as _, Ledger},
    token::StellarAssetClient,
    Address, Env, Symbol,
};

/// Wednesday 2027-01-13 08:00 UTC: a multiple of the grid's 300 s.
const NOW: u64 = 1_799_827_200;
const RES: u64 = 300;
/// $1.15864728 at 14 decimals, the feed's.
const PRICE: i128 = 115_864_728_000_000;
/// RedStone's USDY feed: a 12-hour heartbeat, so 13 hours with a margin.
const MAX_AGE: u64 = 13 * 3600;
const UNIT: i128 = 10_000_000;

fn err<T, E: core::fmt::Debug>(r: Result<T, Result<E, soroban_sdk::InvokeError>>) -> E {
    match r {
        Err(Ok(e)) => e,
        Err(Err(e)) => panic!("not a contract error: {e:?}"),
        Ok(_) => panic!("expected an error"),
    }
}

fn usdy() -> Symbol {
    symbol_short!("USDY")
}

fn ours() -> Asset {
    Asset::Other(usdy())
}

fn config() -> FeedConfig {
    FeedConfig { max_age: MAX_AGE, max_step_bps: 200 }
}

fn env_at(t: u64) -> Env {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|l| l.timestamp = t);
    env
}

fn pushed(env: &Env) -> (FxFeedClient<'_>, Address) {
    let admin = Address::generate(env);
    let id = env.register(FxFeed, (admin.clone(), usdy(), 14u32, RES as u32, Source::Pushed, config()));
    (FxFeedClient::new(env, &id), admin)
}

fn set_time(env: &Env, t: u64) {
    env.ledger().with_mut(|l| l.timestamp = t);
}

// --- Pushed records ----------------------------------------------------------------

#[test]
fn republishes_the_record_in_effect_on_the_grid() {
    let env = env_at(NOW + 120);
    let (feed, _) = pushed(&env);
    assert_eq!(feed.lastprice(&ours()), None);

    // A record published 11 hours ago, as RedStone's are.
    feed.push(&PRICE, &(NOW - 11 * 3600 + 17));
    let last = feed.lastprice(&ours()).unwrap();
    assert_eq!(last, PriceData { price: PRICE, timestamp: NOW });
    // The record one step before is the same source record: no jump for the pool.
    assert_eq!(feed.price(&ours(), &(NOW - RES)), Some(PriceData { price: PRICE, timestamp: NOW - RES }));
    // A time off the grid rounds down to it.
    assert_eq!(feed.price(&ours(), &(NOW - RES + 7)), Some(PriceData { price: PRICE, timestamp: NOW - RES }));
    assert_eq!(feed.last_timestamp(), NOW);
    assert_eq!(feed.source_price(), Some(PriceData { price: PRICE, timestamp: NOW - 11 * 3600 + 17 }));
}

#[test]
fn stops_once_the_source_record_is_past_max_age() {
    let published = NOW - 11 * 3600;
    let env = env_at(NOW);
    let (feed, _) = pushed(&env);
    feed.push(&PRICE, &published);

    set_time(&env, published + MAX_AGE);
    assert!(feed.lastprice(&ours()).is_some());
    set_time(&env, published + MAX_AGE + RES);
    assert_eq!(feed.lastprice(&ours()), None);
    assert_eq!(feed.prices(&ours(), &3), None);
}

#[test]
fn a_new_record_takes_effect_from_its_own_time() {
    let env = env_at(NOW);
    let (feed, _) = pushed(&env);
    feed.push(&PRICE, &(NOW - 6 * 3600));
    let newer = PRICE + PRICE / 1_000; // +0.1%
    feed.push(&newer, &(NOW - 2 * RES + 30));

    assert_eq!(feed.lastprice(&ours()).unwrap().price, newer);
    assert_eq!(feed.price(&ours(), &(NOW - RES)).unwrap().price, newer);
    // Before the new record, the previous one was in effect.
    assert_eq!(feed.price(&ours(), &(NOW - 2 * RES)).unwrap().price, PRICE);
    // Before both, nothing is known.
    assert_eq!(feed.price(&ours(), &(NOW - 7 * 3600)), None);

    let records = feed.prices(&ours(), &4).unwrap();
    assert_eq!(records.len(), 4);
    assert_eq!(records.get(0).unwrap(), PriceData { price: newer, timestamp: NOW });
    assert_eq!(records.get(2).unwrap(), PriceData { price: PRICE, timestamp: NOW - 2 * RES });
}

#[test]
fn answers_only_for_its_asset_and_never_for_the_future() {
    let env = env_at(NOW);
    let (feed, _) = pushed(&env);
    feed.push(&PRICE, &(NOW - 3600));
    assert_eq!(feed.lastprice(&Asset::Other(symbol_short!("BRL"))), None);
    assert_eq!(feed.lastprice(&Asset::Stellar(Address::generate(&env))), None);
    assert_eq!(feed.price(&ours(), &(NOW + RES)), None);
    assert_eq!(feed.assets(), soroban_sdk::vec![&env, ours()]);
    assert_eq!(feed.base(), Asset::Other(Symbol::new(&env, "USD")));
    assert_eq!(feed.decimals(), 14);
    assert_eq!(feed.resolution(), RES as u32);
}

#[test]
fn refuses_bad_pushes() {
    let env = env_at(NOW);
    let (feed, _) = pushed(&env);
    assert_eq!(err(feed.try_push(&0, &(NOW - 60))), Error::InvalidPrice.into());
    assert_eq!(err(feed.try_push(&PRICE, &(NOW + 1))), Error::InvalidTimestamp.into());

    feed.push(&PRICE, &(NOW - 3600));
    // Not newer than the last record.
    assert_eq!(err(feed.try_push(&PRICE, &(NOW - 3600))), Error::InvalidTimestamp.into());
    assert_eq!(err(feed.try_push(&PRICE, &(NOW - 7200))), Error::InvalidTimestamp.into());
    // More than 2% from the last record, either way.
    assert_eq!(err(feed.try_push(&(PRICE * 10_201 / 10_000), &(NOW - 60))), Error::StepTooLarge.into());
    assert_eq!(err(feed.try_push(&(PRICE * 9_799 / 10_000), &(NOW - 60))), Error::StepTooLarge.into());
    // Exactly 2% is allowed.
    feed.push(&(PRICE * 10_200 / 10_000), &(NOW - 60));
    assert_eq!(feed.source_price().unwrap().price, PRICE * 10_200 / 10_000);
}

#[test]
fn only_the_operator_pushes() {
    let env = Env::default();
    env.ledger().with_mut(|l| l.timestamp = NOW);
    let admin = Address::generate(&env);
    let id = env.register(FxFeed, (admin, usdy(), 14u32, RES as u32, Source::Pushed, config()));
    let feed = FxFeedClient::new(&env, &id);
    assert!(feed.try_push(&PRICE, &(NOW - 60)).is_err());
    assert!(feed.try_set_config(&config()).is_err());
}

#[test]
fn config_is_bounded() {
    let env = env_at(NOW);
    let (feed, _) = pushed(&env);
    for bad in [
        FeedConfig { max_age: 0, max_step_bps: 200 },
        FeedConfig { max_age: MAX_AGE_LIMIT + 1, max_step_bps: 200 },
        FeedConfig { max_age: MAX_AGE, max_step_bps: 0 },
        FeedConfig { max_age: MAX_AGE, max_step_bps: 5_001 },
    ] {
        assert_eq!(err(feed.try_set_config(&bad)), Error::InvalidConfig.into());
    }
    let shorter = FeedConfig { max_age: 3600, max_step_bps: 100 };
    feed.set_config(&shorter);
    assert_eq!(feed.config(), shorter);
}

#[test]
fn the_operator_role_moves_only_when_accepted() {
    let env = env_at(NOW);
    let (feed, admin) = pushed(&env);
    let next = Address::generate(&env);
    assert_eq!(err(feed.try_accept_admin()), Error::NoPendingAdmin.into());
    feed.propose_admin(&next);
    assert_eq!(feed.admin(), admin);
    feed.accept_admin();
    assert_eq!(feed.admin(), next);
}

// --- An oracle source --------------------------------------------------------------

/// A SEP-40 source like RedStone's on Stellar: 8 decimals, assets named by contract.
#[contract]
pub struct MockSource;

#[contracttype]
#[derive(Clone)]
enum SourceKey {
    Last,
    Broken,
}

#[contractimpl]
impl MockSource {
    pub fn set(env: Env, price: i128, timestamp: u64) {
        env.storage().instance().set(&SourceKey::Last, &PriceData { price, timestamp });
    }

    pub fn break_it(env: Env) {
        env.storage().instance().set(&SourceKey::Broken, &true);
    }

    pub fn lastprice(env: Env, _asset: Asset) -> Option<PriceData> {
        if env.storage().instance().has(&SourceKey::Broken) {
            panic!("source down");
        }
        env.storage().instance().get(&SourceKey::Last)
    }

    pub fn decimals(_env: Env) -> u32 {
        8
    }
}

fn from_oracle(env: &Env) -> (FxFeedClient<'_>, MockSourceClient<'_>) {
    let source = env.register(MockSource, ());
    let named = Asset::Stellar(Address::generate(env));
    let id = env.register(FxFeed, (Address::generate(env), usdy(), 14u32, RES as u32, Source::Oracle(source.clone(), named), config()));
    (FxFeedClient::new(env, &id), MockSourceClient::new(env, &source))
}

#[test]
fn reads_an_oracle_source_live_in_its_own_decimals() {
    let env = env_at(NOW + 45);
    let (feed, source) = from_oracle(&env);
    assert_eq!(feed.lastprice(&ours()), None);

    source.set(&115_864_728, &(NOW - 11 * 3600)); // $1.15864728 at 8 decimals
    assert_eq!(feed.lastprice(&ours()), Some(PriceData { price: PRICE, timestamp: NOW }));
    assert_eq!(feed.price(&ours(), &(NOW - RES)).unwrap().price, PRICE);
    assert_eq!(feed.source_price(), Some(PriceData { price: PRICE, timestamp: NOW - 11 * 3600 }));
    // Nothing can be pushed over a live source.
    assert_eq!(err(feed.try_push(&PRICE, &(NOW - 60))), Error::NotPushed.into());
}

#[test]
fn just_after_the_source_publishes_the_previous_step_is_unknown() {
    let env = env_at(NOW + 45);
    let (feed, source) = from_oracle(&env);
    source.set(&115_870_000, &(NOW - 100));
    assert!(feed.lastprice(&ours()).is_some());
    // Published after the previous grid time: what held then isn't known.
    assert_eq!(feed.price(&ours(), &(NOW - RES)), None);
    // One step later, both grid times fall after it.
    set_time(&env, NOW + RES);
    assert!(feed.price(&ours(), &NOW).is_some());
}

#[test]
fn a_failing_source_gives_no_price() {
    let env = env_at(NOW);
    let (feed, source) = from_oracle(&env);
    source.set(&115_864_728, &(NOW - 3600));
    source.break_it();
    assert_eq!(feed.lastprice(&ours()), None);
    assert_eq!(feed.source_price(), None);
}

#[test]
fn scales_between_decimals() {
    assert_eq!(scale(115_864_728, 8, 14), Some(PRICE));
    assert_eq!(scale(PRICE, 14, 8), Some(115_864_728));
    assert_eq!(scale(PRICE, 14, 14), Some(PRICE));
    assert_eq!(scale(1, 0, 19), None);
    assert_eq!(scale(i128::MAX, 0, 18), None);
}

// --- With a real FX Pool -----------------------------------------------------------

struct Market<'a> {
    env: Env,
    feed: FxFeedClient<'a>,
    pool: fx_pool::FxPoolClient<'a>,
    usd: Address,
    fund: Address,
}

fn market() -> Market<'static> {
    let env = env_at(NOW);
    let admin = Address::generate(&env);
    let feed_id = env.register(FxFeed, (admin.clone(), usdy(), 14u32, RES as u32, Source::Pushed, config()));
    let usd = env.register_stellar_asset_contract_v2(Address::generate(&env)).address();
    let fund = env.register_stellar_asset_contract_v2(Address::generate(&env)).address();
    let terms = fx_pool::Config {
        spread_bps: 10,
        weekend_spread_bps: 10,
        max_age: 600,
        max_jump_bps: 100,
        limit_window: 50 * UNIT,
        limit_day: 250 * UNIT,
        active: true,
    };
    let pool_id = env.register(fx_pool::FxPool, (admin, usd.clone(), fund.clone(), usdy(), feed_id.clone(), terms));
    StellarAssetClient::new(&env, &usd).mint(&pool_id, &(100 * UNIT));
    StellarAssetClient::new(&env, &fund).mint(&pool_id, &(1_000 * UNIT));
    let feed = FxFeedClient::new(&env, &feed_id);
    let pool = fx_pool::FxPoolClient::new(&env, &pool_id);
    Market { env, feed, pool, usd, fund }
}

#[test]
fn a_pool_swaps_at_the_feed_price_though_the_source_is_hours_old() {
    let m = market();
    m.feed.push(&PRICE, &(NOW - 11 * 3600));

    // Selling 10 USDY: $11.5864728, less the 0.1% spread.
    let trader = Address::generate(&m.env);
    StellarAssetClient::new(&m.env, &m.fund).mint(&trader, &(10 * UNIT));
    let quote = m.pool.quote(&m.fund, &(10 * UNIT));
    assert_eq!(quote.rate, fx_pool::rate_of(14, PRICE).unwrap());
    let (expected, _) = fx_pool::fill(false, 10 * UNIT, quote.rate, 10).unwrap();
    assert_eq!(quote.amount_out, expected);
    assert_eq!(expected / 100_000, 1_157); // about $11.57
    let got = m.pool.swap(&trader, &m.fund, &(10 * UNIT), &expected);
    assert_eq!(got, expected);
    assert_eq!(soroban_sdk::token::TokenClient::new(&m.env, &m.usd).balance(&trader), expected);
}

#[test]
fn the_pool_stops_when_the_source_goes_quiet() {
    let m = market();
    m.feed.push(&PRICE, &(NOW - 11 * 3600));
    set_time(&m.env, NOW + 2 * 3600 + RES);
    assert_eq!(err(m.pool.try_quote(&m.fund, &UNIT)), fx_pool::Error::NoPrice.into());
}

#[test]
fn a_jump_in_the_source_pauses_the_pool_for_one_step() {
    let m = market();
    m.feed.push(&PRICE, &(NOW - 6 * 3600));
    // +1.5%: within the feed's step, past the pool's 1% breaker.
    m.feed.push(&(PRICE * 10_150 / 10_000), &(NOW - 60));
    set_time(&m.env, NOW + 30);
    // The latest grid record (NOW) holds the new price, the one before (NOW - 300) the old.
    assert_eq!(err(m.pool.try_quote(&m.fund, &UNIT)), fx_pool::Error::BreakerOpen.into());
    set_time(&m.env, NOW + RES);
    assert!(m.pool.try_quote(&m.fund, &UNIT).is_ok());
}
