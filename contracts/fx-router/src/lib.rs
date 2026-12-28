#![no_std]
//! # FX Router
//!
//! Swaps one local-currency coin for another in one transaction, through two FX Pools
//! that trade the same dollar stablecoin: it sells the first coin to its pool for
//! dollars, then the dollars to the second pool for the second coin. A business in
//! São Paulo that owes a supplier in Buenos Aires sells reais and the supplier's pesos
//! arrive, at the two oracle rates less each pool's spread, with one signature.
//!
//! **Each pool runs its own leg** exactly as it runs a direct swap: its rate, spread,
//! circuit breakers, trading limits and inventory all apply. The router adds the
//! trader's floor on the whole route (`min_out`), checked against what actually
//! arrived, so a price update between the quote and the signature can't surprise it.
//!
//! **Authorization.** The trader signs for the router's call and for the one transfer
//! of what it sells. The router signs for its own transfers to each pool
//! (`authorize_as_current_contract`), so the dollars in the middle never reach the
//! trader's account, which needs no trustline for them.
//!
//! **Nothing to trust between calls.** The router has no owner, no settings and no
//! storage. It holds coins only inside a call, and pays out only what arrived during
//! that call: tokens sent to it by mistake stay where they are.

use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token, vec, Address, Env,
    IntoVal, Symbol,
};

#[cfg(test)]
mod test;

const DAY_LEDGERS: u32 = 17_280;
const INSTANCE_TTL_THRESHOLD: u32 = DAY_LEDGERS * 30;
const INSTANCE_TTL_EXTEND_TO: u32 = DAY_LEDGERS * 90;

// ---------------------------------------------------------------------------
// The FX Pool's interface (contracts/fx-pool).
// ---------------------------------------------------------------------------

/// What one pool's swap would give now: the FX Pool's `Quote`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Quote {
    /// The oracle's rate: units of the local currency per dollar, 14 decimals.
    pub rate: i128,
    pub rate_at: u64,
    pub spread_bps: u32,
    pub amount_out: i128,
    /// What the spread kept, in the token this leg gives.
    pub fee: i128,
}

#[contractclient(name = "PoolClient")]
pub trait Pool {
    /// The dollar stablecoin, the local-currency token, and the currency's oracle code.
    fn pair(env: Env) -> (Address, Address, Symbol);
    fn quote(env: Env, sell: Address, amount_in: i128) -> Quote;
    fn swap(env: Env, trader: Address, sell: Address, amount_in: i128, min_out: i128) -> i128;
}

// ---------------------------------------------------------------------------
// Types.
// ---------------------------------------------------------------------------

/// What a route would give now, leg by leg.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RouteQuote {
    /// Selling the first coin to its pool: `amount_out` is the dollars in the middle.
    pub first: Quote,
    /// Selling those dollars to the second pool.
    pub second: Quote,
    /// What the trader receives.
    pub amount_out: i128,
}

/// Numbered after the FX Pool's errors (1 to 13), which pass through unchanged when a
/// leg fails, so a caller can tell which contract refused.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// The amount is not positive, or the floor is negative.
    InvalidAmount = 101,
    /// The two pools trade different dollar stablecoins.
    DollarMismatch = 102,
    /// Both pools trade the same coin.
    SameCurrency = 103,
    /// The route would give less than `min_out`.
    SlippageExceeded = 104,
}

#[contractevent(topics = ["routed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Routed {
    #[topic]
    pub trader: Address,
    pub sold: Address,
    pub bought: Address,
    pub amount_in: i128,
    /// The dollars that passed between the two pools.
    pub dollars: i128,
    pub amount_out: i128,
}

// ---------------------------------------------------------------------------
// Contract.
// ---------------------------------------------------------------------------

#[contract]
pub struct FxRouter;

#[contractimpl]
impl FxRouter {
    /// What selling `amount_in` of `pool_in`'s currency for `pool_out`'s gives now. Fails
    /// as `swap` would, except for each pool's trading limits, inventory and pause,
    /// which only its swap checks.
    pub fn quote(env: Env, pool_in: Address, pool_out: Address, amount_in: i128) -> RouteQuote {
        if amount_in <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        let route = route(&env, &pool_in, &pool_out);
        let first = PoolClient::new(&env, &pool_in).quote(&route.sell, &amount_in);
        let second = PoolClient::new(&env, &pool_out).quote(&route.usd, &first.amount_out);
        RouteQuote { amount_out: second.amount_out, first, second }
    }

    /// Sells `amount_in` of `pool_in`'s currency for `pool_out`'s, through their shared
    /// dollar stablecoin, and returns what the trader received. Fails if that is less
    /// than `min_out`, or if either pool refuses its leg.
    pub fn swap(env: Env, trader: Address, pool_in: Address, pool_out: Address, amount_in: i128, min_out: i128) -> i128 {
        trader.require_auth();
        if amount_in <= 0 || min_out < 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        let route = route(&env, &pool_in, &pool_out);
        let router = env.current_contract_address();
        let sold = token::Client::new(&env, &route.sell);
        let usd = token::Client::new(&env, &route.usd);
        let bought = token::Client::new(&env, &route.buy);

        sold.transfer(&trader, &router, &amount_in);

        // Leg one: the coin for dollars. Each leg's floor is one stroop; the route's is below.
        let usd_before = usd.balance(&router);
        allow_transfer(&env, &route.sell, &router, &pool_in, amount_in);
        PoolClient::new(&env, &pool_in).swap(&router, &route.sell, &amount_in, &1);
        let dollars = usd.balance(&router) - usd_before;

        // Leg two: the dollars for the other coin.
        let buy_before = bought.balance(&router);
        allow_transfer(&env, &route.usd, &router, &pool_out, dollars);
        PoolClient::new(&env, &pool_out).swap(&router, &route.usd, &dollars, &1);
        let amount_out = bought.balance(&router) - buy_before;
        if amount_out < min_out {
            panic_with_error!(&env, Error::SlippageExceeded);
        }

        bought.transfer(&router, &trader, &amount_out);
        Routed { trader, sold: route.sell, bought: route.buy, amount_in, dollars, amount_out }.publish(&env);
        let to = INSTANCE_TTL_EXTEND_TO.min(env.storage().max_ttl());
        env.storage().instance().extend_ttl(INSTANCE_TTL_THRESHOLD.min(to), to);
        amount_out
    }
}

// ---------------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------------

struct Route {
    usd: Address,
    sell: Address,
    buy: Address,
}

/// The coins a route moves, once the two pools are known to share their dollar.
fn route(env: &Env, pool_in: &Address, pool_out: &Address) -> Route {
    let (usd, sell, _) = PoolClient::new(env, pool_in).pair();
    let (usd_out, buy, _) = PoolClient::new(env, pool_out).pair();
    if usd != usd_out {
        panic_with_error!(env, Error::DollarMismatch);
    }
    if sell == buy {
        panic_with_error!(env, Error::SameCurrency);
    }
    Route { usd, sell, buy }
}

/// Signs, as the router, for the one transfer the next pool makes from it.
fn allow_transfer(env: &Env, token: &Address, from: &Address, to: &Address, amount: i128) {
    env.authorize_as_current_contract(vec![
        env,
        InvokerContractAuthEntry::Contract(SubContractInvocation {
            context: ContractContext {
                contract: token.clone(),
                fn_name: Symbol::new(env, "transfer"),
                args: (from.clone(), to.clone(), amount).into_val(env),
            },
            sub_invocations: vec![env],
        }),
    ]);
}
