extern crate std;

use super::*;
use fx_pool::{fill, rate_of, Asset, Config, FxPool, FxPoolClient, PriceData};
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short,
    testutils::{Address as _, Ledger, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    xdr::ScErrorType,
    vec, Address, Env, InvokeError, IntoVal, Symbol, Vec,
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

fn brl() -> Symbol {
    symbol_short!("BRL")
}

fn ars() -> Symbol {
    symbol_short!("ARS")
}

/// The oracle's price of one unit in dollars for `hundredths` / 100 units per dollar.
fn price_for(hundredths: i128) -> i128 {
    ONE * 100 / hundredths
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
    router: FxRouterClient<'a>,
    oracle: MockOracleClient<'a>,
    reais: FxPoolClient<'a>,
    pesos: FxPoolClient<'a>,
    usd: TokenClient<'a>,
    brl: TokenClient<'a>,
    ars: TokenClient<'a>,
    trader: Address,
}

fn setup() -> Setup<'static> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(NOW);
    let oracle_id = env.register(MockOracle, ());
    let oracle = MockOracleClient::new(&env, &oracle_id);
    let sac = |env: &Env| env.register_stellar_asset_contract_v2(Address::generate(env)).address();
    let (usd, brl_token, ars_token) = (sac(&env), sac(&env), sac(&env));
    let admin = Address::generate(&env);
    let reais = env.register(FxPool, (admin.clone(), usd.clone(), brl_token.clone(), brl(), oracle_id.clone(), config()));
    let pesos = env.register(FxPool, (admin, usd.clone(), ars_token.clone(), ars(), oracle_id, config()));
    // Each pool holds 10,000 dollars and about as much of its currency.
    let mint = |token: &Address, to: &Address, amount: i128| StellarAssetClient::new(&env, token).mint(to, &amount);
    mint(&usd, &reais, 10_000 * UNIT);
    mint(&brl_token, &reais, 55_000 * UNIT);
    mint(&usd, &pesos, 10_000 * UNIT);
    mint(&ars_token, &pesos, 16_000_000 * UNIT);
    // The trader holds reais and nothing else.
    let trader = Address::generate(&env);
    mint(&brl_token, &trader, 50_000 * UNIT);
    // Two records five minutes apart: 5.50 reais and 1,600 pesos per dollar.
    for (symbol, hundredths) in [(brl(), 550), (ars(), 160_000)] {
        oracle.set_last(&symbol, &price_for(hundredths), &(NOW - 300));
        oracle.set_last(&symbol, &price_for(hundredths), &NOW);
    }
    let router = env.register(FxRouter, ());
    Setup {
        router: FxRouterClient::new(&env, &router),
        oracle,
        reais: FxPoolClient::new(&env, &reais),
        pesos: FxPoolClient::new(&env, &pesos),
        usd: TokenClient::new(&env, &usd),
        brl: TokenClient::new(&env, &brl_token),
        ars: TokenClient::new(&env, &ars_token),
        env,
        trader,
    }
}

/// The contract error a failed call ended with: the router's own, or a pool's passed through.
fn code<T>(r: Result<T, Result<soroban_sdk::Error, InvokeError>>) -> u32 {
    match r {
        Err(Ok(e)) if e.is_type(ScErrorType::Contract) => e.get_code(),
        Err(Err(InvokeError::Contract(c))) => c,
        Err(e) => panic!("not a contract error: {e:?}"),
        Ok(_) => panic!("expected an error"),
    }
}

/// Every balance the route touches: the trader's, each pool's and the router's own.
fn balances(s: &Setup) -> std::vec::Vec<i128> {
    let mut all = std::vec::Vec::new();
    for who in [&s.trader, &s.reais.address, &s.pesos.address, &s.router.address] {
        for token in [&s.usd, &s.brl, &s.ars] {
            all.push(token.balance(who));
        }
    }
    all
}

fn both(s: &Setup) -> Vec<Address> {
    vec![&s.env, s.reais.address.clone(), s.pesos.address.clone()]
}

fn back(s: &Setup) -> Vec<Address> {
    vec![&s.env, s.pesos.address.clone(), s.reais.address.clone()]
}

#[test]
fn reais_buy_pesos_through_dollars_in_one_call() {
    let s = setup();
    let amount = 100 * UNIT;
    // What each pool gives on its own: reais for dollars, then dollars for pesos.
    let brl_rate = rate_of(14, price_for(550)).unwrap();
    let (dollars, fee_in) = fill(false, amount, brl_rate, 30).unwrap();
    let (pesos, fee_out) = fill(true, dollars, 1_600 * ONE, 30).unwrap();
    // 100 reais is 18.18 dollars, less 0.3%; that buys 1,600 pesos each, less 0.3%.
    assert_eq!(dollars, 18_1272726);
    assert_eq!(pesos, 28_916_6252515);

    let q = s.router.quote(&s.brl.address, &both(&s), &amount);
    let (first, second) = (q.legs.get_unchecked(0), q.legs.get_unchecked(1));
    assert_eq!((first.amount_out, first.fee, second.amount_out, second.fee), (dollars, fee_in, pesos, fee_out));
    assert_eq!(q.amount_out, pesos);
    assert_eq!((first.rate, second.rate, second.rate_at), (brl_rate, 1_600 * ONE, NOW));

    let out = s.router.swap(&s.trader, &s.brl.address, &both(&s), &amount, &q.amount_out, &s.trader);
    assert_eq!(out, pesos);
    assert_eq!(s.brl.balance(&s.trader), 49_900 * UNIT);
    assert_eq!(s.ars.balance(&s.trader), pesos);
    // The dollars went pool to pool and never reached the trader.
    assert_eq!(s.usd.balance(&s.trader), 0);
    assert_eq!(s.reais.reserves().usd, 10_000 * UNIT - dollars);
    assert_eq!(s.pesos.reserves().usd, 10_000 * UNIT + dollars);
    assert_eq!(s.reais.reserves().local, 55_000 * UNIT + amount);
    assert_eq!(s.pesos.reserves().local, 16_000_000 * UNIT - pesos);
    // Each pool counts its leg against its own limits.
    assert_eq!(s.reais.reserves().window.net, -dollars);
    assert_eq!(s.pesos.reserves().window.net, dollars);
    for token in [&s.usd, &s.brl, &s.ars] {
        assert_eq!(token.balance(&s.router.address), 0);
    }
}

#[test]
fn a_route_pays_someone_else_in_their_currency() {
    let s = setup();
    let supplier = Address::generate(&s.env);
    // Reais in from the trader, pesos out to its supplier.
    let q = s.router.quote(&s.brl.address, &both(&s), &(100 * UNIT));
    assert_eq!(s.router.swap(&s.trader, &s.brl.address, &both(&s), &(100 * UNIT), &q.amount_out, &supplier), q.amount_out);
    assert_eq!(s.ars.balance(&supplier), q.amount_out);
    assert_eq!(s.ars.balance(&s.trader), 0);
    // One pool is enough to pay in a currency the payer doesn't hold: dollars in, pesos out.
    StellarAssetClient::new(&s.env, &s.usd.address).mint(&s.trader, &(10 * UNIT));
    let one = vec![&s.env, s.pesos.address.clone()];
    let q = s.router.quote(&s.usd.address, &one, &(10 * UNIT));
    assert_eq!(q.amount_out, fill(true, 10 * UNIT, 1_600 * ONE, 30).unwrap().0);
    let had = s.ars.balance(&supplier);
    s.router.swap(&s.trader, &s.usd.address, &one, &(10 * UNIT), &q.amount_out, &supplier);
    assert_eq!(s.ars.balance(&supplier), had + q.amount_out);
    assert_eq!(s.usd.balance(&s.trader), 0);
}

#[test]
fn the_trader_signs_only_the_route_and_what_it_sells() {
    let s = setup();
    let amount = 10 * UNIT;
    let floor = s.router.quote(&s.brl.address, &both(&s), &amount).amount_out;
    let route = (s.trader.clone(), s.brl.address.clone(), both(&s), amount, floor, s.trader.clone());
    let sells = MockAuthInvoke {
        contract: &s.brl.address,
        fn_name: "transfer",
        args: (s.trader.clone(), s.router.address.clone(), amount).into_val(&s.env),
        sub_invokes: &[],
    };
    // Without the transfer of what it sells, the trader's signature doesn't cover the route.
    s.env.mock_auths(&[MockAuth {
        address: &s.trader,
        invoke: &MockAuthInvoke { contract: &s.router.address, fn_name: "swap", args: route.clone().into_val(&s.env), sub_invokes: &[] },
    }]);
    assert!(s.router.try_swap(&route.0, &route.1, &route.2, &route.3, &route.4, &route.5).is_err());
    // With it, the route runs: the router signs for its own transfers to each pool.
    s.env.mock_auths(&[MockAuth {
        address: &s.trader,
        invoke: &MockAuthInvoke { contract: &s.router.address, fn_name: "swap", args: route.clone().into_val(&s.env), sub_invokes: &[sells] },
    }]);
    assert_eq!(s.router.swap(&route.0, &route.1, &route.2, &route.3, &route.4, &route.5), floor);
}

#[test]
fn a_route_short_of_the_floor_is_refused_and_nothing_moves() {
    let s = setup();
    let q = s.router.quote(&s.brl.address, &both(&s), &(100 * UNIT));
    let before = balances(&s);
    assert_eq!(
        code(s.router.try_swap(&s.trader, &s.brl.address, &both(&s), &(100 * UNIT), &(q.amount_out + 1), &s.trader)),
        Error::SlippageExceeded as u32
    );
    assert_eq!(balances(&s), before);
}

#[test]
fn a_rate_that_moves_after_the_quote_is_caught_by_the_floor() {
    let s = setup();
    let q = s.router.quote(&s.brl.address, &both(&s), &(100 * UNIT));
    // The peso strengthens 1% before the trader's swap lands; each leg alone would still fill.
    s.env.ledger().set_timestamp(NOW + 300);
    s.oracle.set_last(&ars(), &price_for(158_400), &(NOW + 300));
    s.oracle.set_last(&brl(), &price_for(550), &(NOW + 300));
    assert_eq!(code(s.router.try_swap(&s.trader, &s.brl.address, &both(&s), &(100 * UNIT), &q.amount_out, &s.trader)), Error::SlippageExceeded as u32);
    let moved = s.router.quote(&s.brl.address, &both(&s), &(100 * UNIT)).amount_out;
    assert!(moved < q.amount_out);
    assert_eq!(s.router.swap(&s.trader, &s.brl.address, &both(&s), &(100 * UNIT), &moved, &s.trader), moved);
}

#[test]
fn a_leg_its_pool_refuses_fails_the_whole_route_with_the_pools_error() {
    let s = setup();
    let before = balances(&s);
    // The peso pool is paused (FX Pool error 3).
    s.pesos.set_config(&Config { active: false, ..config() });
    assert_eq!(code(s.router.try_swap(&s.trader, &s.brl.address, &both(&s), &(100 * UNIT), &0, &s.trader)), 3);
    s.pesos.set_config(&config());
    // 30,000 reais is about 5,450 dollars out of the real pool: past its 5-minute limit (error 9).
    assert_eq!(code(s.router.try_swap(&s.trader, &s.brl.address, &both(&s), &(30_000 * UNIT), &0, &s.trader)), 9);
    // A stale rate on either side stops it (error 5).
    s.env.ledger().set_timestamp(NOW + 400);
    s.oracle.set_last(&ars(), &price_for(160_000), &(NOW + 300));
    assert_eq!(code(s.router.try_quote(&s.brl.address, &both(&s), &(100 * UNIT))), 5);
    assert_eq!(balances(&s), before);
}

#[test]
fn a_route_must_hand_each_pool_a_coin_it_trades() {
    let s = setup();
    let amount = 100 * UNIT;
    let other_usd = s.env.register_stellar_asset_contract_v2(Address::generate(&s.env)).address();
    let elsewhere = s.env.register(FxPool, (Address::generate(&s.env), other_usd, s.ars.address.clone(), ars(), s.oracle.address.clone(), config()));
    let invalid = Error::InvalidRoute as u32;
    // Pools priced in different dollars don't join.
    assert_eq!(code(s.router.try_quote(&s.brl.address, &vec![&s.env, s.reais.address.clone(), elsewhere], &amount)), invalid);
    // The first pool must trade what's sold; a route has one or two pools.
    assert_eq!(code(s.router.try_quote(&s.ars.address, &both(&s), &amount)), invalid);
    assert_eq!(code(s.router.try_quote(&s.brl.address, &Vec::new(&s.env), &amount)), invalid);
    let three = vec![&s.env, s.reais.address.clone(), s.pesos.address.clone(), s.pesos.address.clone()];
    assert_eq!(code(s.router.try_swap(&s.trader, &s.brl.address, &three, &amount, &0, &s.trader)), invalid);
    // Reais to dollars and back to reais goes nowhere.
    let round = vec![&s.env, s.reais.address.clone(), s.reais.address.clone()];
    assert_eq!(code(s.router.try_swap(&s.trader, &s.brl.address, &round, &amount, &0, &s.trader)), Error::SameCurrency as u32);
    assert_eq!(code(s.router.try_quote(&s.brl.address, &both(&s), &0)), Error::InvalidAmount as u32);
    assert_eq!(code(s.router.try_swap(&s.trader, &s.brl.address, &both(&s), &amount, &-1, &s.trader)), Error::InvalidAmount as u32);
}

#[test]
fn tokens_sent_to_the_router_stay_where_they_are() {
    let s = setup();
    StellarAssetClient::new(&s.env, &s.ars.address).mint(&s.router.address, &(50 * UNIT));
    StellarAssetClient::new(&s.env, &s.usd.address).mint(&s.router.address, &(5 * UNIT));
    let q = s.router.quote(&s.brl.address, &both(&s), &(100 * UNIT));
    assert_eq!(s.router.swap(&s.trader, &s.brl.address, &both(&s), &(100 * UNIT), &0, &s.trader), q.amount_out);
    assert_eq!(s.ars.balance(&s.trader), q.amount_out);
    assert_eq!((s.ars.balance(&s.router.address), s.usd.balance(&s.router.address)), (50 * UNIT, 5 * UNIT));
}

#[test]
fn the_route_runs_both_ways() {
    let s = setup();
    let pesos = s.router.swap(&s.trader, &s.brl.address, &both(&s), &(100 * UNIT), &0, &s.trader);
    let reais = s.router.swap(&s.trader, &s.ars.address, &back(&s), &pesos, &0, &s.trader);
    // Four spreads of 0.3% later, about 98.8 reais come back.
    assert!(reais > 98_7 * UNIT / 10 && reais < 98_9 * UNIT / 10, "{reais}");
    assert_eq!(s.brl.balance(&s.trader), 49_900 * UNIT + reais);
    assert_eq!(s.ars.balance(&s.trader), 0);
}

#[test]
fn a_reserve_routes_like_a_pool_and_mints_what_the_supplier_receives() {
    let s = setup();
    let env = &s.env;
    // A reserve issuing pesos of Mexico at 20 per dollar, with a 500-dollar buffer.
    let mxn = symbol_short!("MXN");
    let oracle = s.oracle.address.clone();
    s.oracle.set_last(&mxn, &price_for(2_000), &(NOW - 300));
    s.oracle.set_last(&mxn, &price_for(2_000), &NOW);
    let coin = env.register_stellar_asset_contract_v2(Address::generate(env)).address();
    let terms = fx_reserve::Config {
        spread_bps: 30,
        weekend_spread_bps: 100,
        max_age: 360,
        max_jump_bps: 300,
        limit_window: 5_000 * UNIT,
        limit_day: 20_000 * UNIT,
        min_ratio_bps: 12_000,
        active: true,
    };
    let id = env.register(fx_reserve::FxReserve, (Address::generate(env), s.usd.address.clone(), coin.clone(), mxn, oracle, terms));
    StellarAssetClient::new(env, &coin).set_admin(&id);
    StellarAssetClient::new(env, &s.usd.address).mint(&id, &(500 * UNIT));
    let reserve = fx_reserve::FxReserveClient::new(env, &id);
    let pesos = TokenClient::new(env, &coin);

    // Reais to the real's pool for dollars, the dollars to the reserve, newly minted pesos to a supplier.
    let supplier = Address::generate(env);
    let route = vec![env, s.reais.address.clone(), id.clone()];
    let q = s.router.quote(&s.brl.address, &route, &(1_100 * UNIT));
    let out = s.router.swap(&s.trader, &s.brl.address, &route, &(1_100 * UNIT), &q.amount_out, &supplier);
    assert_eq!(out, q.amount_out);
    assert_eq!(pesos.balance(&supplier), out);
    assert_eq!(reserve.supply(), out);
    // The router keeps nothing, and the reserve holds the coin's backing, not the coin.
    assert_eq!(pesos.balance(&s.router.address), 0);
    assert_eq!(s.usd.balance(&s.router.address), 0);
    assert_eq!(pesos.balance(&id), 0);

    // The supplier sells them back the same way: burned at the reserve, reais from the pool.
    let back = vec![env, id.clone(), s.reais.address.clone()];
    let returned = s.router.swap(&supplier, &coin, &back, &out, &1, &supplier);
    assert!(returned > 0);
    assert_eq!(pesos.balance(&supplier), 0);
    assert_eq!(reserve.supply(), 0);
    assert_eq!(s.brl.balance(&supplier), returned);
}
