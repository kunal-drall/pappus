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

fn mxn() -> Symbol {
    symbol_short!("MXN")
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
        limit_window: 1_000 * UNIT,
        limit_day: 5_000 * UNIT,
        min_ratio_bps: 12_000,
        active: true,
    }
}

struct Setup<'a> {
    env: Env,
    reserve: FxReserveClient<'a>,
    oracle: MockOracleClient<'a>,
    usd: TokenClient<'a>,
    coin: TokenClient<'a>,
    trader: Address,
    admin: Address,
}

/// A reserve for pesos at 20 per dollar, holding `buffer` dollars of the operator's
/// own; `handed` says whether the issuer has made it the coin's admin.
fn setup_with(buffer: i128, handed: bool) -> Setup<'static> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(NOW);
    let oracle_id = env.register(MockOracle, ());
    let oracle = MockOracleClient::new(&env, &oracle_id);
    let usd = env.register_stellar_asset_contract_v2(Address::generate(&env)).address();
    let issuer = Address::generate(&env);
    let coin = env.register_stellar_asset_contract_v2(issuer).address();
    let admin = Address::generate(&env);
    let trader = Address::generate(&env);
    let id = env.register(FxReserve, (admin.clone(), usd.clone(), coin.clone(), mxn(), oracle_id, config()));
    if handed {
        StellarAssetClient::new(&env, &coin).set_admin(&id);
    }
    if buffer > 0 {
        StellarAssetClient::new(&env, &usd).mint(&id, &buffer);
    }
    StellarAssetClient::new(&env, &usd).mint(&trader, &(10_000 * UNIT));
    oracle.set_at(&mxn(), &(NOW - 300), &price_for(20));
    oracle.set_last(&mxn(), &price_for(20), &NOW);
    Setup {
        reserve: FxReserveClient::new(&env, &id),
        oracle,
        usd: TokenClient::new(&env, &usd),
        coin: TokenClient::new(&env, &coin),
        env,
        trader,
        admin,
    }
}

fn setup() -> Setup<'static> {
    setup_with(100 * UNIT, true)
}

/// Moves the oracle to `per_usd` without tripping the breaker: two records that agree.
fn move_rate(s: &Setup, per_usd: i128) {
    let now = s.env.ledger().timestamp();
    s.oracle.set_at(&mxn(), &(now - 300), &price_for(per_usd));
    s.oracle.set_last(&mxn(), &price_for(per_usd), &now);
}

fn err<T, E: core::fmt::Debug>(r: Result<T, Result<E, soroban_sdk::InvokeError>>) -> E {
    match r {
        Err(Ok(e)) => e,
        Err(Err(e)) => panic!("not a contract error: {e:?}"),
        Ok(_) => panic!("expected an error"),
    }
}

#[test]
fn dollars_mint_pesos_at_the_oracle_rate_less_the_spread() {
    let s = setup();
    let q = s.reserve.quote(&s.usd.address, &(100 * UNIT));
    assert_eq!(q.rate, 20 * ONE);
    assert_eq!(q.spread_bps, 30);
    // 100 dollars at 20 pesos is 2,000 pesos; the spread keeps 6.
    assert_eq!(q.fee, 6 * UNIT);
    assert_eq!(q.amount_out, 1_994 * UNIT);

    let out = s.reserve.swap(&s.trader, &s.usd.address, &(100 * UNIT), &q.amount_out);
    assert_eq!(out, 1_994 * UNIT);
    assert_eq!(s.coin.balance(&s.trader), 1_994 * UNIT);
    assert_eq!(s.reserve.supply(), 1_994 * UNIT);
    assert_eq!(s.usd.balance(&s.reserve.address), 200 * UNIT);

    let b = s.reserve.backing();
    assert_eq!(b.usd, 200 * UNIT);
    assert_eq!(b.supply, 1_994 * UNIT);
    assert_eq!(b.liabilities, 997 * UNIT / 10); // 1,994 pesos at 20 = 99.70 dollars
    assert_eq!(b.ratio_bps, Some(20_060)); // 200 / 99.70, rounded down
    assert_eq!(b.min_ratio_bps, 12_000);
}

#[test]
fn nothing_outstanding_has_no_ratio_and_minting_needs_a_buffer_first() {
    let s = setup_with(0, true);
    let b = s.reserve.backing();
    assert_eq!((b.usd, b.supply, b.liabilities, b.ratio_bps), (0, 0, 0, None));
    // With no buffer, even a fully paid mint leaves 100.3% against a 120% floor.
    assert_eq!(s.reserve.reserves().local, 0);
    assert_eq!(err(s.reserve.try_swap(&s.trader, &s.usd.address, &UNIT, &0)), Error::BelowMinRatio.into());
}

#[test]
fn minting_stops_where_the_buffer_runs_out() {
    let s = setup_with(10 * UNIT, true);
    // 10 dollars of buffer carries 50 dollars of coin at a 120% floor: 1,000 pesos.
    let r = s.reserve.reserves();
    assert_eq!(r.usd, 10 * UNIT);
    assert_eq!(r.local, 1_000 * UNIT);
    assert_eq!(err(s.reserve.try_swap(&s.trader, &s.usd.address, &(100 * UNIT), &0)), Error::BelowMinRatio.into());

    s.reserve.swap(&s.trader, &s.usd.address, &(50 * UNIT), &0);
    let b = s.reserve.backing();
    assert!(b.ratio_bps.unwrap() >= 12_000);
    // The spread left a sliver of room; a further dollar is past it.
    assert_eq!(err(s.reserve.try_swap(&s.trader, &s.usd.address, &UNIT, &0)), Error::BelowMinRatio.into());
}

#[test]
fn pesos_redeem_for_dollars_and_are_burned() {
    let s = setup();
    s.reserve.swap(&s.trader, &s.usd.address, &(100 * UNIT), &0);
    let before = s.usd.balance(&s.trader);
    let q = s.reserve.quote(&s.coin.address, &(1_000 * UNIT));
    // 1,000 pesos at 20 is 50 dollars; the spread keeps 0.15.
    assert_eq!(q.amount_out, 4_985 * UNIT / 100);
    let out = s.reserve.swap(&s.trader, &s.coin.address, &(1_000 * UNIT), &q.amount_out);
    assert_eq!(out, q.amount_out);
    assert_eq!(s.usd.balance(&s.trader), before + out);
    assert_eq!(s.coin.balance(&s.trader), 994 * UNIT);
    // Burned, not held: the reserve keeps no coin, and the supply fell by what came in.
    assert_eq!(s.coin.balance(&s.reserve.address), 0);
    assert_eq!(s.reserve.supply(), 994 * UNIT);
}

#[test]
fn below_full_backing_every_redemption_pays_the_same_share() {
    let s = setup();
    s.reserve.swap(&s.trader, &s.usd.address, &(100 * UNIT), &0);
    // The peso more than doubles: 1,994 pesos are now worth 249.25 dollars against 200 held.
    move_rate(&s, 8);
    let b = s.reserve.backing();
    assert_eq!(b.liabilities, 24_925 * UNIT / 100);
    assert_eq!(b.ratio_bps, Some(8_024));

    // Minting is refused under the floor; redemptions still pay, pro rata.
    assert_eq!(err(s.reserve.try_swap(&s.trader, &s.usd.address, &UNIT, &0)), Error::BelowMinRatio.into());
    let full = fill(false, 997 * UNIT, 8 * ONE, 30).unwrap().0;
    let q = s.reserve.quote(&s.coin.address, &(997 * UNIT));
    assert_eq!(q.amount_out, full * (200 * UNIT) / b.liabilities);
    let out = s.reserve.swap(&s.trader, &s.coin.address, &(997 * UNIT), &0);
    assert_eq!(out, q.amount_out);
    // Whoever redeems next gets the same share or better (the spread stays behind).
    assert!(s.reserve.backing().ratio_bps.unwrap() >= 8_024);
}

#[test]
fn the_operator_withdraws_only_what_sits_above_the_floor() {
    let s = setup();
    s.reserve.swap(&s.trader, &s.usd.address, &(100 * UNIT), &0);
    // 200 held against 99.70 owed: the floor keeps 119.64, so 80.36 may leave.
    assert_eq!(err(s.reserve.try_withdraw(&(81 * UNIT), &s.admin)), Error::BelowMinRatio.into());
    s.reserve.withdraw(&(80 * UNIT), &s.admin);
    assert_eq!(s.usd.balance(&s.admin), 80 * UNIT);
    assert_eq!(err(s.reserve.try_withdraw(&UNIT, &s.admin)), Error::BelowMinRatio.into());
    assert_eq!(err(s.reserve.try_withdraw(&0, &s.admin)), Error::InvalidAmount.into());

    // With nothing outstanding the buffer is the operator's to take.
    let empty = setup();
    empty.reserve.withdraw(&(100 * UNIT), &empty.admin);
    assert_eq!(err(empty.reserve.try_withdraw(&1, &empty.admin)), Error::InsufficientLiquidity.into());
}

#[test]
fn the_reserve_mints_only_once_it_is_the_coins_admin() {
    let s = setup_with(100 * UNIT, false);
    assert_eq!(err(s.reserve.try_swap(&s.trader, &s.usd.address, &(10 * UNIT), &0)), Error::NotCoinAdmin.into());
    assert_eq!(s.usd.balance(&s.trader), 10_000 * UNIT);
}

#[test]
fn breakers_stop_swaps_but_not_the_proof_of_reserve() {
    let s = setup();
    s.reserve.swap(&s.trader, &s.usd.address, &(100 * UNIT), &0);
    s.env.ledger().set_timestamp(NOW + 361);
    assert_eq!(err(s.reserve.try_swap(&s.trader, &s.usd.address, &UNIT, &0)), Error::StalePrice.into());
    assert_eq!(err(s.reserve.try_withdraw(&UNIT, &s.admin)), Error::StalePrice.into());
    assert_eq!(s.reserve.backing().supply, 1_994 * UNIT);

    // A record 10% away from the one before trips the jump breaker.
    s.env.ledger().set_timestamp(NOW + 600);
    s.oracle.set_at(&mxn(), &(NOW + 300), &price_for(20));
    s.oracle.set_last(&mxn(), &(price_for(20) * 11 / 10), &(NOW + 600));
    assert_eq!(err(s.reserve.try_swap(&s.trader, &s.coin.address, &UNIT, &0)), Error::BreakerOpen.into());
}

#[test]
fn net_dollars_are_capped_per_window_and_the_trader_names_a_minimum() {
    let s = setup_with(1_000 * UNIT, true);
    assert_eq!(err(s.reserve.try_swap(&s.trader, &s.usd.address, &(1_001 * UNIT), &0)), Error::WindowLimit.into());
    let q = s.reserve.quote(&s.usd.address, &(100 * UNIT));
    assert_eq!(err(s.reserve.try_swap(&s.trader, &s.usd.address, &(100 * UNIT), &(q.amount_out + 1))), Error::SlippageExceeded.into());
    s.reserve.swap(&s.trader, &s.usd.address, &(900 * UNIT), &0);
    assert_eq!(err(s.reserve.try_swap(&s.trader, &s.usd.address, &(101 * UNIT), &0)), Error::WindowLimit.into());
    // reserves() reports what the window still allows, in pesos.
    assert_eq!(s.reserve.reserves().local, 100 * 20 * UNIT);
}

#[test]
fn weekends_stay_open_at_a_wider_spread_and_a_paused_reserve_only_quotes() {
    let s = setup();
    // Saturday 2027-01-16 12:00 UTC.
    let saturday = NOW + 3 * DAY + 4 * 3600;
    s.env.ledger().set_timestamp(saturday);
    move_rate(&s, 20);
    assert_eq!(s.reserve.quote(&s.usd.address, &(100 * UNIT)).spread_bps, 100);

    let mut paused = config();
    paused.active = false;
    s.reserve.set_config(&paused);
    assert_eq!(s.reserve.quote(&s.usd.address, &UNIT).amount_out, 1_980 * UNIT / 100);
    assert_eq!(err(s.reserve.try_swap(&s.trader, &s.usd.address, &UNIT, &0)), Error::PoolClosed.into());
}

#[test]
fn only_its_two_tokens_trade_and_terms_stay_in_bounds() {
    let s = setup();
    let other = s.env.register_stellar_asset_contract_v2(Address::generate(&s.env)).address();
    assert_eq!(err(s.reserve.try_quote(&other, &UNIT)), Error::InvalidToken.into());
    assert_eq!(err(s.reserve.try_swap(&s.trader, &other, &UNIT, &0)), Error::InvalidToken.into());
    assert_eq!(err(s.reserve.try_quote(&s.usd.address, &0)), Error::InvalidAmount.into());
    assert_eq!(err(s.reserve.try_quote(&s.usd.address, &i128::MAX)), Error::InvalidAmount.into());

    for bad in [
        Config { min_ratio_bps: 9_999, ..config() },
        Config { min_ratio_bps: 50_001, ..config() },
        Config { spread_bps: 501, ..config() },
        Config { weekend_spread_bps: 10, ..config() },
        Config { limit_day: UNIT, ..config() },
    ] {
        assert_eq!(err(s.reserve.try_set_config(&bad)), Error::InvalidConfig.into());
    }
    let looser = Config { min_ratio_bps: 15_000, ..config() };
    s.reserve.set_config(&looser);
    // The operator's key signed for it.
    assert_eq!(s.env.auths()[0].0, s.admin);
    assert_eq!(s.reserve.config(), looser);
}

#[test]
fn the_operator_role_moves_only_when_accepted() {
    let s = setup();
    assert_eq!(err(s.reserve.try_accept_admin()), Error::NoPendingAdmin.into());
    let next = Address::generate(&s.env);
    s.reserve.propose_admin(&next);
    assert_eq!(s.reserve.admin(), s.admin);
    s.reserve.accept_admin();
    assert_eq!(s.reserve.admin(), next);
}

#[test]
fn capacity_and_pro_rata_maths() {
    // 10 dollars of buffer at 120%: (10 * 1.0 - 1.2 * 0) / 0.2 = 50 dollars.
    assert_eq!(mint_capacity(10 * UNIT, 0, 12_000), 50 * UNIT);
    assert_eq!(mint_capacity(120 * UNIT, 100 * UNIT, 12_000), 0);
    assert_eq!(mint_capacity(100 * UNIT, 100 * UNIT, 10_000), i128::MAX);
    assert_eq!(pro_rata(100, 50, 100), Some(50));
    assert_eq!(pro_rata(100, 150, 100), Some(100));
    assert_eq!(pro_rata(100, 0, 100), Some(0));
    assert_eq!(liabilities(1, 20 * ONE), Some(1)); // rounded up
    assert_eq!(liabilities(0, 20 * ONE), Some(0));
}
