#![no_std]
//! # FX Router
//!
//! Runs a swap through one or two FX Pools in one transaction and delivers what it
//! bought to any account. Two pools that trade the same dollar stablecoin join two
//! currencies: a business in São Paulo sells reais to the real's pool for dollars, the
//! dollars go to the peso's pool, and its supplier in Buenos Aires receives pesos, at the
//! two oracle rates less each pool's spread, with one signature. One pool pays someone
//! in a currency the payer doesn't hold: dollars in, pesos out, to the supplier.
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
    IntoVal, Symbol, Vec,
};

#[cfg(test)]
mod test;

/// The most pools a route runs through: two join any two currencies.
pub const MAX_HOPS: u32 = 2;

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
    /// Each pool's quote, in route order: each leg sells what the one before bought.
    pub legs: Vec<Quote>,
    /// What the route delivers.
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
    /// No pools, more than `MAX_HOPS`, or a pool that doesn't trade the coin the route
    /// holds at that point (two pools must share their dollar stablecoin).
    InvalidRoute = 102,
    /// The route ends in the coin it starts with.
    SameCurrency = 103,
    /// The route would give less than `min_out`.
    SlippageExceeded = 104,
}

#[contractevent(topics = ["routed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Routed {
    #[topic]
    pub trader: Address,
    /// Who received what the route bought: the trader, or whoever it paid.
    pub to: Address,
    pub sold: Address,
    pub bought: Address,
    pub amount_in: i128,
    pub amount_out: i128,
}

// ---------------------------------------------------------------------------
// Contract.
// ---------------------------------------------------------------------------

#[contract]
pub struct FxRouter;

#[contractimpl]
impl FxRouter {
    /// What selling `amount_in` of `sell` through `pools`, in order, gives now. Fails as
    /// `swap` would, except for each pool's trading limits, inventory and pause, which
    /// only its swap checks.
    pub fn quote(env: Env, sell: Address, pools: Vec<Address>, amount_in: i128) -> RouteQuote {
        if amount_in <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        let coins = plan(&env, &sell, &pools);
        let mut legs = Vec::new(&env);
        let mut amount = amount_in;
        for (i, pool) in pools.iter().enumerate() {
            let q = PoolClient::new(&env, &pool).quote(&coins.get_unchecked(i as u32), &amount);
            amount = q.amount_out;
            legs.push_back(q);
        }
        RouteQuote { legs, amount_out: amount }
    }

    /// Sells `amount_in` of `sell` through `pools`, in order, and delivers what the last
    /// one gives to `to` (the trader itself, or anyone it pays). Returns that amount.
    /// Fails if it is less than `min_out`, or if any pool refuses its leg.
    pub fn swap(env: Env, trader: Address, sell: Address, pools: Vec<Address>, amount_in: i128, min_out: i128, to: Address) -> i128 {
        trader.require_auth();
        if amount_in <= 0 || min_out < 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        let coins = plan(&env, &sell, &pools);
        let router = env.current_contract_address();
        token::Client::new(&env, &sell).transfer(&trader, &router, &amount_in);

        // Each leg sells what the one before bought. A leg's own floor is one stroop; the route's is below.
        let mut amount = amount_in;
        for (i, pool) in pools.iter().enumerate() {
            let given = coins.get_unchecked(i as u32);
            let got = token::Client::new(&env, &coins.get_unchecked(i as u32 + 1));
            let before = got.balance(&router);
            allow_transfer(&env, &given, &router, &pool, amount);
            PoolClient::new(&env, &pool).swap(&router, &given, &amount, &1);
            amount = got.balance(&router) - before;
        }
        if amount < min_out {
            panic_with_error!(&env, Error::SlippageExceeded);
        }

        let bought = coins.last_unchecked();
        token::Client::new(&env, &bought).transfer(&router, &to, &amount);
        Routed { trader, to, sold: sell, bought, amount_in, amount_out: amount }.publish(&env);
        let to = INSTANCE_TTL_EXTEND_TO.min(env.storage().max_ttl());
        env.storage().instance().extend_ttl(INSTANCE_TTL_THRESHOLD.min(to), to);
        amount
    }
}

// ---------------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------------

/// The coin the route holds before each leg and after the last: `sell`, then whatever
/// each pool gives for it. Fails unless every pool trades the coin it is handed.
fn plan(env: &Env, sell: &Address, pools: &Vec<Address>) -> Vec<Address> {
    if pools.is_empty() || pools.len() > MAX_HOPS {
        panic_with_error!(env, Error::InvalidRoute);
    }
    let mut coins = vec![env, sell.clone()];
    let mut holding = sell.clone();
    for pool in pools.iter() {
        let (usd, local, _) = PoolClient::new(env, &pool).pair();
        holding = if holding == usd {
            local
        } else if holding == local {
            usd
        } else {
            panic_with_error!(env, Error::InvalidRoute)
        };
        coins.push_back(holding.clone());
    }
    if holding == *sell {
        panic_with_error!(env, Error::SameCurrency);
    }
    coins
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
