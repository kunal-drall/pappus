extern crate std;

use super::*;
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short,
    testutils::{Address as _, Ledger},
    vec, Address, Env, Symbol, Vec,
};

const NOW: u64 = 1_800_000_000;
const ONE: i128 = 100_000_000_000_000; // 1.0 at 14 decimals

/// Minimal SEP-40 oracle for tests: prices are set per symbol, or per Stellar
/// asset as a list of recent records (newest first).
#[contract]
pub struct MockOracle;

#[contracttype]
#[derive(Clone)]
enum MockKey {
    Stellar(Address),
}

#[contractimpl]
impl MockOracle {
    pub fn set(env: Env, symbol: Symbol, price: i128, timestamp: u64) {
        env.storage()
            .instance()
            .set(&symbol, &PriceData { price, timestamp });
    }

    pub fn set_history(env: Env, asset: Address, records: Vec<PriceData>) {
        env.storage().instance().set(&MockKey::Stellar(asset), &records);
    }

    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        match asset {
            Asset::Other(symbol) => env.storage().instance().get(&symbol),
            Asset::Stellar(address) => {
                let records: Option<Vec<PriceData>> =
                    env.storage().instance().get(&MockKey::Stellar(address));
                records.and_then(|r| r.first())
            }
        }
    }

    pub fn prices(env: Env, asset: Asset, records: u32) -> Option<Vec<PriceData>> {
        match asset {
            Asset::Other(symbol) => {
                let p: Option<PriceData> = env.storage().instance().get(&symbol);
                p.map(|p| vec![&env, p])
            }
            Asset::Stellar(address) => {
                let all: Vec<PriceData> = env.storage().instance().get(&MockKey::Stellar(address))?;
                Some(all.slice(0..records.min(all.len())))
            }
        }
    }

    pub fn decimals(_env: Env) -> u32 {
        14
    }
}

/// A contract that is not an oracle, to check broken feeds are skipped.
#[contract]
pub struct NotAnOracle;

#[contractimpl]
impl NotAnOracle {
    pub fn hello(_env: Env) -> u32 {
        1
    }
}

struct Setup<'a> {
    env: Env,
    guard: FxGuardClient<'a>,
    fx: MockOracleClient<'a>,
    market: MockOracleClient<'a>,
    admin: Address,
}

fn usdc() -> Symbol {
    symbol_short!("USDC")
}
fn eurc() -> Symbol {
    symbol_short!("EURC")
}
fn other(s: &str) -> FeedAsset {
    FeedAsset::Other(Symbol::new(&Env::default(), s))
}

fn default_policy() -> Policy {
    Policy {
        max_age: 900,
        max_spread_bps: 100,
        min_feeds: 2,
        max_tolerance_bps: 300,
    }
}

fn official(env: &Env, oracle: &Address, from: FeedAsset, to: FeedAsset) -> Feed {
    let _ = env;
    Feed { oracle: oracle.clone(), from, to, kind: FeedKind::Official, records: 1 }
}

fn market(oracle: &Address, from: FeedAsset, to: FeedAsset, records: u32) -> Feed {
    Feed { oracle: oracle.clone(), from, to, kind: FeedKind::Market, records }
}

fn config(feeds: Vec<Feed>, max_basis_bps: u32, max_jump_bps: u32) -> PairConfig {
    PairConfig { feeds, max_basis_bps, max_jump_bps }
}

fn setup_with(policy: Policy) -> Setup<'static> {
    let env = Env::default();
    env.ledger().set_timestamp(NOW);
    env.mock_all_auths();

    let fx_id = env.register(MockOracle, ());
    let market_id = env.register(MockOracle, ());
    let fx = MockOracleClient::new(&env, &fx_id);
    let market_client = MockOracleClient::new(&env, &market_id);

    // EUR = 1.07 USD (official feed); USDC = 1.00, EURC = 1.072 USD (market feed).
    fx.set(&symbol_short!("EUR"), &107_000_000_000_000, &(NOW - 60));
    market_client.set(&usdc(), &ONE, &(NOW - 60));
    market_client.set(&eurc(), &107_200_000_000_000, &(NOW - 60));

    let admin = Address::generate(&env);
    let guard_id = env.register(FxGuard, (admin.clone(), policy.clone()));
    let guard = FxGuardClient::new(&env, &guard_id);

    guard.set_pair(
        &usdc(),
        &eurc(),
        &config(
            vec![
                &env,
                official(&env, &fx_id, FeedAsset::Base, FeedAsset::Other(symbol_short!("EUR"))),
                market(&market_id, FeedAsset::Other(usdc()), FeedAsset::Other(eurc()), 1),
            ],
            policy.max_spread_bps,
            policy.max_spread_bps,
        ),
    );

    Setup {
        env,
        guard,
        fx,
        market: market_client,
        admin,
    }
}

fn setup() -> Setup<'static> {
    setup_with(default_policy())
}

// Expected rates: official feed 1/1.07, market feed 1/1.072. The same vectors
// are in test/guard.test.ts.
const FX_RATE: i128 = 93_457_943_925_233;
const MARKET_RATE: i128 = 93_283_582_089_552;
const MEDIAN: i128 = (FX_RATE + MARKET_RATE) / 2;

#[test]
fn reference_is_the_market_rate_checked_against_the_official_rate() {
    let s = setup();
    let r = s.guard.reference(&usdc(), &eurc());
    assert_eq!(r.rate, MARKET_RATE);
    assert_eq!(r.market_rate, Some(MARKET_RATE));
    assert_eq!(r.official_rate, Some(FX_RATE));
    assert_eq!(r.basis_bps, Some(-18));
    assert_eq!(r.feeds_used, 2);
    assert_eq!(r.spread_bps, 0);
    assert_eq!(r.jump_bps, None);
    assert_eq!(r.oldest_timestamp, NOW - 60);
}

#[test]
fn with_only_official_feeds_the_reference_is_their_median() {
    let s = setup();
    let second = s.env.register(MockOracle, ());
    MockOracleClient::new(&s.env, &second).set(&symbol_short!("EUR"), &107_200_000_000_000, &(NOW - 60));
    s.guard.set_pair(
        &usdc(),
        &eurc(),
        &config(
            vec![
                &s.env,
                official(&s.env, &s.fx.address, FeedAsset::Base, other("EUR")),
                official(&s.env, &second, FeedAsset::Base, other("EUR")),
            ],
            100,
            100,
        ),
    );
    let r = s.guard.reference(&usdc(), &eurc());
    assert_eq!(r.rate, MEDIAN);
    assert_eq!(r.spread_bps, 18);
    assert_eq!(r.market_rate, None);
    assert_eq!(r.basis_bps, None);
}

#[test]
fn stale_feed_is_ignored() {
    let s = setup_with(Policy {
        min_feeds: 1,
        ..default_policy()
    });
    let second = s.env.register(MockOracle, ());
    MockOracleClient::new(&s.env, &second).set(&symbol_short!("EUR"), &107_200_000_000_000, &(NOW - 10_000));
    s.guard.set_pair(
        &usdc(),
        &eurc(),
        &config(
            vec![
                &s.env,
                official(&s.env, &s.fx.address, FeedAsset::Base, other("EUR")),
                official(&s.env, &second, FeedAsset::Base, other("EUR")),
            ],
            100,
            100,
        ),
    );
    let r = s.guard.reference(&usdc(), &eurc());
    assert_eq!(r.feeds_used, 1);
    assert_eq!(r.rate, FX_RATE);
}

#[test]
fn a_stale_official_feed_does_not_drop_the_basis_bound() {
    // Two market feeds keep min_feeds met once the official feed goes stale.
    let s = setup();
    let dex = s.env.register(MockOracle, ());
    let dex_client = MockOracleClient::new(&s.env, &dex);
    dex_client.set(&usdc(), &ONE, &(NOW - 60));
    dex_client.set(&eurc(), &120_000_000_000_000, &(NOW - 60));
    s.market.set(&eurc(), &120_000_000_000_000, &(NOW - 60));
    let mut pair = s.guard.pair(&usdc(), &eurc());
    pair.feeds.push_back(market(&dex, FeedAsset::Other(usdc()), FeedAsset::Other(eurc()), 1));
    s.guard.set_pair(&usdc(), &eurc(), &pair);
    let err = s.guard.try_reference(&usdc(), &eurc()).unwrap_err().unwrap();
    assert_eq!(err, Error::BasisTooWide.into());

    s.fx.set(&symbol_short!("EUR"), &107_000_000_000_000, &(NOW - 10_000));
    let err = s.guard.try_reference(&usdc(), &eurc()).unwrap_err().unwrap();
    assert_eq!(err, Error::NotEnoughFreshFeeds.into());
}

#[test]
fn stale_market_feeds_do_not_fall_back_to_the_official_rate() {
    // Two official feeds keep min_feeds met once the market feed goes stale.
    let s = setup();
    let second = s.env.register(MockOracle, ());
    MockOracleClient::new(&s.env, &second).set(&symbol_short!("EUR"), &107_000_000_000_000, &(NOW - 60));
    let mut pair = s.guard.pair(&usdc(), &eurc());
    pair.feeds.push_back(official(&s.env, &second, FeedAsset::Base, other("EUR")));
    s.guard.set_pair(&usdc(), &eurc(), &pair);
    assert_eq!(s.guard.reference(&usdc(), &eurc()).rate, MARKET_RATE);

    s.market.set(&eurc(), &107_200_000_000_000, &(NOW - 10_000));
    let err = s.guard.try_reference(&usdc(), &eurc()).unwrap_err().unwrap();
    assert_eq!(err, Error::NotEnoughFreshFeeds.into());
}

#[test]
fn official_feeds_that_disagree_are_an_error_even_with_a_market() {
    let s = setup();
    let second = s.env.register(MockOracle, ());
    MockOracleClient::new(&s.env, &second).set(&symbol_short!("EUR"), &110_000_000_000_000, &(NOW - 60));
    let mut pair = s.guard.pair(&usdc(), &eurc());
    pair.max_basis_bps = 1200;
    pair.feeds.push_back(official(&s.env, &second, FeedAsset::Base, other("EUR")));
    s.guard.set_pair(&usdc(), &eurc(), &pair);
    let err = s.guard.try_reference(&usdc(), &eurc()).unwrap_err().unwrap();
    assert_eq!(err, Error::SpreadTooWide.into());
}

#[test]
fn too_few_fresh_feeds_is_an_error() {
    let s = setup();
    s.market.set(&eurc(), &107_200_000_000_000, &(NOW - 10_000));
    let err = s.guard.try_reference(&usdc(), &eurc()).unwrap_err().unwrap();
    assert_eq!(err, Error::NotEnoughFreshFeeds.into());
}

#[test]
fn a_market_too_far_from_the_official_rate_is_refused_unless_the_pair_allows_it() {
    let s = setup();
    // EURC trades at 1.20 USD while EUR is 1.07: -1083 bps.
    s.market.set(&eurc(), &120_000_000_000_000, &(NOW - 60));
    let err = s.guard.try_reference(&usdc(), &eurc()).unwrap_err().unwrap();
    assert_eq!(err, Error::BasisTooWide.into());

    let mut pair = s.guard.pair(&usdc(), &eurc());
    pair.max_basis_bps = 1200;
    s.guard.set_pair(&usdc(), &eurc(), &pair);
    let r = s.guard.reference(&usdc(), &eurc());
    assert_eq!(r.basis_bps, Some(-1083));
    assert_eq!(r.rate, ONE * ONE / 120_000_000_000_000);
}

#[test]
fn market_feeds_that_disagree_are_an_error() {
    let s = setup();
    let dex = s.env.register(MockOracle, ());
    MockOracleClient::new(&s.env, &dex).set(&eurc(), &120_000_000_000_000, &(NOW - 60));
    MockOracleClient::new(&s.env, &dex).set(&usdc(), &ONE, &(NOW - 60));
    let mut pair = s.guard.pair(&usdc(), &eurc());
    pair.max_basis_bps = 1200;
    pair.feeds.push_back(market(&dex, FeedAsset::Other(usdc()), FeedAsset::Other(eurc()), 1));
    s.guard.set_pair(&usdc(), &eurc(), &pair);
    let err = s.guard.try_reference(&usdc(), &eurc()).unwrap_err().unwrap();
    assert_eq!(err, Error::SpreadTooWide.into());
}

#[test]
fn broken_and_missing_feeds_are_skipped() {
    let s = setup();
    let not_oracle = s.env.register(NotAnOracle, ());
    s.guard.set_pair(
        &usdc(),
        &eurc(),
        &config(
            vec![
                &s.env,
                official(&s.env, &not_oracle, FeedAsset::Base, other("EUR")),
                official(&s.env, &s.fx.address, FeedAsset::Base, other("JPY")), // not priced
                official(&s.env, &s.fx.address, FeedAsset::Base, other("EUR")),
                market(&s.market.address, FeedAsset::Other(usdc()), FeedAsset::Other(eurc()), 1),
            ],
            100,
            100,
        ),
    );
    let r = s.guard.reference(&usdc(), &eurc());
    assert_eq!(r.feeds_used, 2);
    assert_eq!(r.rate, MARKET_RATE);
}

#[test]
fn an_odd_number_of_market_feeds_takes_the_middle_one() {
    let s = setup();
    let mut pair = s.guard.pair(&usdc(), &eurc());
    for price in [107_100_000_000_000i128, 107_150_000_000_000] {
        let o = s.env.register(MockOracle, ());
        let c = MockOracleClient::new(&s.env, &o);
        c.set(&usdc(), &ONE, &(NOW - 60));
        c.set(&eurc(), &price, &(NOW - 60));
        pair.feeds.push_back(market(&o, FeedAsset::Other(usdc()), FeedAsset::Other(eurc()), 1));
    }
    s.guard.set_pair(&usdc(), &eurc(), &pair);
    let r = s.guard.reference(&usdc(), &eurc());
    assert_eq!(r.feeds_used, 4);
    assert_eq!(r.rate, ONE * ONE / 107_150_000_000_000);
}

/// A Stellar DEX style feed: the coin priced in the oracle's base, over a window.
fn windowed(s: &Setup, prices: &[i128]) -> PairConfig {
    let dex = s.env.register(MockOracle, ());
    let sac = Address::generate(&s.env);
    let mut records = Vec::new(&s.env);
    for (i, p) in prices.iter().enumerate() {
        records.push_back(PriceData { price: *p, timestamp: NOW - 60 - 300 * i as u64 });
    }
    MockOracleClient::new(&s.env, &dex).set_history(&sac, &records);
    config(
        vec![
            &s.env,
            official(&s.env, &s.fx.address, FeedAsset::Base, other("EUR")),
            market(&dex, FeedAsset::Base, FeedAsset::Stellar(sac), 12),
        ],
        100,
        100,
    )
}

#[test]
fn a_windowed_feed_uses_the_median_of_its_records() {
    let s = setup();
    // Newest first: the latest price is close to the window's median.
    let mut history = [107_200_000_000_000i128; 12];
    history[0] = 107_250_000_000_000;
    history[5] = 106_000_000_000_000; // one outlier in the window doesn't move the median
    s.guard.set_pair(&usdc(), &eurc(), &windowed(&s, &history));
    let r = s.guard.reference(&usdc(), &eurc());
    assert_eq!(r.rate, MARKET_RATE);
    assert_eq!(r.jump_bps, Some(4));
}

#[test]
fn a_market_whose_latest_price_jumped_from_its_recent_median_is_refused() {
    let s = setup();
    let mut history = [107_200_000_000_000i128; 12];
    history[0] = 103_000_000_000_000; // the coin just got 4% cheaper
    s.guard.set_pair(&usdc(), &eurc(), &windowed(&s, &history));
    let err = s.guard.try_reference(&usdc(), &eurc()).unwrap_err().unwrap();
    assert_eq!(err, Error::MarketMoving.into());
}

#[test]
fn floor_applies_tolerance() {
    let s = setup();
    let amount_in: i128 = 1_000_000_000; // 100 USDC at 7 decimals
    let floor = s.guard.floor(&usdc(), &eurc(), &amount_in, &50);
    assert_eq!(floor, amount_in * MARKET_RATE * 9_950 / (RATE_SCALE * BPS));
    assert_eq!(floor, 928_171_641); // 92.8171641 EURC
}

#[test]
fn check_accepts_fair_fill_and_rejects_bad_fill() {
    let s = setup();
    let amount_in: i128 = 1_000_000_000; // 100 USDC

    // A fill like mainnet on 2026-12-26: 100 USDC -> 93.6177440 EURC.
    let fair = s.guard.check(&usdc(), &eurc(), &amount_in, &936_177_440, &50);
    assert!(fair.ok);
    assert!(fair.deviation_bps > 0);

    // A fill like testnet on 2026-12-26: 100 USDC -> 0.0044380 EURC.
    let bad = s.guard.check(&usdc(), &eurc(), &amount_in, &44_380, &50);
    assert!(!bad.ok);
    assert!(bad.deviation_bps < -9_900);
}

#[test]
fn tolerance_above_policy_is_rejected() {
    let s = setup();
    let err = s
        .guard
        .try_floor(&usdc(), &eurc(), &1_000_000_000, &301)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, Error::ToleranceTooHigh.into());
}

#[test]
fn invalid_amount_is_rejected() {
    let s = setup();
    let err = s
        .guard
        .try_floor(&usdc(), &eurc(), &0, &50)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, Error::InvalidAmount.into());
}

#[test]
fn unknown_pair_is_an_error() {
    let s = setup();
    let err = s
        .guard
        .try_reference(&eurc(), &usdc())
        .unwrap_err()
        .unwrap();
    assert_eq!(err, Error::PairNotFound.into());
}

#[test]
fn reverse_pair_uses_base_on_the_to_side() {
    let s = setup_with(Policy {
        min_feeds: 1,
        ..default_policy()
    });
    s.guard.set_pair(
        &eurc(),
        &usdc(),
        &config(
            vec![&s.env, official(&s.env, &s.fx.address, other("EUR"), FeedAsset::Base)],
            100,
            100,
        ),
    );
    let r = s.guard.reference(&eurc(), &usdc());
    assert_eq!(r.rate, 107_000_000_000_000); // 1.07 USDC per EURC
}

#[test]
fn admin_functions_require_admin_auth() {
    let s = setup();
    s.guard.remove_pair(&usdc(), &eurc());
    let auths = s.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, s.admin);
}

#[test]
fn feeds_with_no_symbol_on_either_side_are_rejected() {
    let s = setup();
    let err = s
        .guard
        .try_set_pair(
            &usdc(),
            &eurc(),
            &config(
                vec![&s.env, official(&s.env, &s.fx.address, FeedAsset::Base, FeedAsset::Base)],
                100,
                100,
            ),
        )
        .unwrap_err()
        .unwrap();
    assert_eq!(err, Error::InvalidFeeds.into());
}

#[test]
fn invalid_policy_is_rejected() {
    let s = setup();
    let err = s
        .guard
        .try_set_policy(&Policy {
            min_feeds: 0,
            ..default_policy()
        })
        .unwrap_err()
        .unwrap();
    assert_eq!(err, Error::InvalidPolicy.into());
}
