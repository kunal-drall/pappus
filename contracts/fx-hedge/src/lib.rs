#![no_std]
// `open` takes each term as its own argument, so a wallet shows them to the signer.
#![allow(clippy::too_many_arguments)]
//! # FX Hedge
//!
//! Rate locks for businesses that will buy or sell US dollars later: cash-settled
//! forwards (non-deliverable forwards) on a currency's rate against the dollar,
//! collateralised and settled in a dollar stablecoin, fixed by a SEP-40 oracle.
//!
//! An importer in Buenos Aires who pays a supplier 10,000 USD in 30 days locks a
//! rate today (`BuyUsd`). If the peso is weaker on the day, the hedge pays the
//! difference in dollars; if it is stronger, the business pays it. An exporter who
//! will be paid in dollars and convert them locks the other side (`SellUsd`).
//!
//! **Fully collateralised, no margin calls.** The business puts up `cap_bps` of the
//! amount as margin and the pool reserves the same amount. Settlement moves at
//! most that much either way, so the worst case is known on day one and no one
//! can be liquidated. The settlement is
//!
//! ```text
//! BuyUsd:  amount * (fixing - rate) / fixing     (paid to the business when positive)
//! SellUsd: amount * (rate - fixing) / fixing
//! ```
//!
//! clamped to `[-margin, +margin]`, where rates are units of the currency per US
//! dollar with 14 decimals and `fixing` is the oracle's price at maturity.
//!
//! **The rate.** `forward = spot * (1 + carry * tenor / year)`, where `carry` is
//! the market's yearly forward premium (roughly the currency's interest rate
//! minus the dollar's), and the pool's spread is added against the business.
//! A business names the worst rate it accepts (`limit`), as `destMin` does for a
//! payment, so a price update between the quote and the signature can't surprise it.
//!
//! **Settlement** is open to anyone once the oracle has published the fixing.
//! Maturities are aligned to the oracle's resolution, so the fixing is the
//! oracle's own record for that moment; if that one record is missing, the first
//! record within `FIXING_WINDOW` periods after it is used. Only if the oracle has
//! none of them (an outage, or history it no longer keeps, about a day) is the
//! hedge voided and both margins returned. The operator runs a keeper that
//! settles every hedge at maturity, so a losing side can't wait for a void.
//!
//! **Nobody can block a settlement.** What the business receives is sent in the
//! same call when it can be; if the transfer fails (a removed trustline, a frozen
//! account), the result is still recorded and the amount is held for `claim`.
//!
//! **The pool's operator (the admin)** sets markets and adds or withdraws free
//! liquidity. It can't touch reserved liquidity, a business's margin or what is
//! held for a business, and the oracle and token are fixed when the contract is
//! created. A new operator must accept the role (`propose_admin`, `accept_admin`).

use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, token, Address, Env, Symbol, Vec,
};

#[cfg(test)]
mod test;

/// Basis points in 100%.
pub const BPS: i128 = 10_000;
/// Seconds in a 365-day year.
pub const YEAR: i128 = 31_536_000;
/// Decimals of every rate this contract returns.
pub const RATE_DECIMALS: u32 = 14;
/// Hedges listed per owner (the newest; older ones stay readable by id).
pub const MAX_LISTED: u32 = 50;
/// Largest yearly carry a market may set (500%).
pub const MAX_CARRY_BPS: i32 = 50_000;
/// Largest spread a market may set (10%).
pub const MAX_SPREAD_BPS: u32 = 1_000;
/// Longest tenor a policy may allow, so a hedge record always outlives its maturity.
pub const MAX_TENOR: u64 = 120 * 86_400;
/// Oracle periods after maturity searched for a fixing when the maturity's own record is missing.
pub const FIXING_WINDOW: u64 = 12;

const DAY_LEDGERS: u32 = 17_280;
const INSTANCE_TTL_THRESHOLD: u32 = DAY_LEDGERS * 30;
const INSTANCE_TTL_EXTEND_TO: u32 = DAY_LEDGERS * 90;
/// Hedge records outlive their maturity by this long.
const RECORD_AFTER_MATURITY_LEDGERS: u32 = DAY_LEDGERS * 30;

// ---------------------------------------------------------------------------
// SEP-40 oracle interface (matches Reflector's contracts).
// ---------------------------------------------------------------------------

/// SEP-40 asset identifier.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

/// SEP-40 price record.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contractclient(name = "PriceOracleClient")]
pub trait PriceOracle {
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
    fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData>;
    fn decimals(env: Env) -> u32;
    fn resolution(env: Env) -> u32;
}

// ---------------------------------------------------------------------------
// Types.
// ---------------------------------------------------------------------------

/// Which way the business is exposed.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Side {
    /// It will buy dollars with the currency (an importer paying in USD): a weaker
    /// currency at maturity pays it.
    BuyUsd,
    /// It will sell dollars for the currency (an exporter paid in USD): a stronger
    /// currency at maturity pays it.
    SellUsd,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Status {
    Open,
    Settled,
    /// The oracle no longer had the fixing; both margins were returned.
    Voided,
}

/// Limits for every market.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Policy {
    /// Shortest and longest hedge, in seconds.
    pub min_tenor: u64,
    pub max_tenor: u64,
    /// Oldest oracle price a new hedge may be priced from, in seconds.
    pub max_age: u64,
    /// Margin bounds, in basis points of the amount.
    pub min_cap_bps: u32,
    pub max_cap_bps: u32,
}

/// One currency the pool hedges against the dollar.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Market {
    /// Yearly forward premium in basis points: positive when the currency trades
    /// weaker forward (it pays more interest than the dollar).
    pub carry_bps: i32,
    /// The pool's spread, in basis points, added against the business.
    pub spread_bps: u32,
    /// Smallest and largest amount, in stroops of the dollar stablecoin.
    pub min_notional: i128,
    pub max_notional: i128,
    /// New hedges are accepted only while active.
    pub active: bool,
}

/// What a hedge would be, priced from the oracle now.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Quote {
    /// Units of the currency per dollar: the oracle's price now.
    pub spot: i128,
    pub spot_at: u64,
    /// Spot carried to maturity, before the spread.
    pub forward: i128,
    /// The rate the business locks.
    pub rate: i128,
    /// Margin each side puts up, and the most either side can receive.
    pub margin: i128,
    pub maturity: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Hedge {
    pub id: u64,
    pub owner: Address,
    pub currency: Symbol,
    pub side: Side,
    pub notional: i128,
    pub spot: i128,
    pub rate: i128,
    pub margin: i128,
    pub opened_at: u64,
    pub maturity: u64,
    pub status: Status,
    /// The oracle's rate at maturity, once settled (0 before, and when voided).
    pub fixing: i128,
    /// When the oracle recorded the fixing: the maturity, or the first record after it (0 until settled).
    pub fixed_at: u64,
    /// What the business received (positive) or paid (negative) beyond its margin.
    pub payout: i128,
}

/// The pool's liquidity, in stroops of the dollar stablecoin.
#[contracttype]
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Pool {
    /// Available for new hedges, and the only part the operator can withdraw.
    pub free: i128,
    /// Set aside for open hedges.
    pub reserved: i128,
    /// Margin businesses have put up for open hedges.
    pub collateral: i128,
    /// Settled amounts a business could not receive yet, held for `claim`.
    pub owed: i128,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    Token,
    Oracle,
    Policy,
    Pool,
    NextId,
    Currencies,
    Market(Symbol),
    Hedge(u64),
    Owner(Address),
    /// Held for an owner whose settlement transfer failed.
    Claim(Address),
    PendingAdmin,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    MarketNotFound = 1,
    MarketClosed = 2,
    InvalidAmount = 3,
    InvalidTenor = 4,
    InvalidCap = 5,
    /// The oracle has no price for the currency.
    NoPrice = 6,
    /// The oracle's latest price is older than the policy allows.
    StalePrice = 7,
    /// The rate is worse than the business's limit.
    RateMoved = 8,
    /// The pool can't reserve the margin.
    PoolExhausted = 9,
    HedgeNotFound = 10,
    /// The hedge is already settled or voided.
    HedgeClosed = 11,
    NotMatured = 12,
    /// The oracle hasn't published the fixing yet.
    NotFixedYet = 13,
    InvalidPolicy = 14,
    InvalidMarket = 15,
    InsufficientFree = 16,
    /// The forward or locked rate would not be positive.
    RateOutOfRange = 17,
    NothingToClaim = 18,
    NoPendingAdmin = 19,
}

#[contractevent(topics = ["hedge_opened"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HedgeOpened {
    #[topic]
    pub id: u64,
    #[topic]
    pub owner: Address,
    pub currency: Symbol,
    pub side: Side,
    pub notional: i128,
    pub rate: i128,
    pub margin: i128,
    pub maturity: u64,
}

#[contractevent(topics = ["hedge_settled"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HedgeSettled {
    #[topic]
    pub id: u64,
    #[topic]
    pub owner: Address,
    pub fixing: i128,
    pub payout: i128,
}

#[contractevent(topics = ["hedge_voided"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HedgeVoided {
    #[topic]
    pub id: u64,
    #[topic]
    pub owner: Address,
}

/// A settlement's transfer to the owner failed; the amount is held for `claim`.
#[contractevent(topics = ["payout_held"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PayoutHeld {
    #[topic]
    pub owner: Address,
    pub amount: i128,
}

#[contractevent(topics = ["claimed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Claimed {
    #[topic]
    pub owner: Address,
    pub amount: i128,
}

#[contractevent(topics = ["admin_changed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminChanged {
    pub admin: Address,
}

#[contractevent(topics = ["market_set"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MarketSet {
    #[topic]
    pub currency: Symbol,
    pub market: Market,
}

#[contractevent(topics = ["pool_funded"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PoolFunded {
    pub amount: i128,
    pub free: i128,
}

#[contractevent(topics = ["pool_withdrawn"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PoolWithdrawn {
    pub amount: i128,
    pub to: Address,
    pub free: i128,
}

// ---------------------------------------------------------------------------
// Contract.
// ---------------------------------------------------------------------------

#[contract]
pub struct FxHedge;

#[contractimpl]
impl FxHedge {
    /// `token` is the dollar stablecoin hedges are margined and settled in;
    /// `oracle` prices each currency in US dollars (Reflector's FX oracle).
    pub fn __constructor(env: Env, admin: Address, token: Address, oracle: Address, policy: Policy) {
        validate_policy(&env, &policy);
        let store = env.storage().instance();
        store.set(&DataKey::Admin, &admin);
        store.set(&DataKey::Token, &token);
        store.set(&DataKey::Oracle, &oracle);
        store.set(&DataKey::Policy, &policy);
        store.set(&DataKey::Pool, &Pool::default());
        store.set(&DataKey::NextId, &1u64);
        store.set(&DataKey::Currencies, &Vec::<Symbol>::new(&env));
    }

    // --- Reads ---------------------------------------------------------------

    pub fn admin(env: Env) -> Address {
        get(&env, &DataKey::Admin)
    }

    pub fn token(env: Env) -> Address {
        get(&env, &DataKey::Token)
    }

    pub fn oracle(env: Env) -> Address {
        get(&env, &DataKey::Oracle)
    }

    pub fn policy(env: Env) -> Policy {
        get(&env, &DataKey::Policy)
    }

    pub fn pool(env: Env) -> Pool {
        get(&env, &DataKey::Pool)
    }

    /// Currencies with a market, active or not.
    pub fn currencies(env: Env) -> Vec<Symbol> {
        get(&env, &DataKey::Currencies)
    }

    pub fn market(env: Env, currency: Symbol) -> Option<Market> {
        env.storage().instance().get(&DataKey::Market(currency))
    }

    /// How many hedges have been opened; ids run from 1 to this.
    pub fn count(env: Env) -> u64 {
        get::<u64>(&env, &DataKey::NextId) - 1
    }

    /// What is held for `owner` after a settlement transfer failed.
    pub fn claimable(env: Env, owner: Address) -> i128 {
        env.storage().persistent().get(&DataKey::Claim(owner)).unwrap_or(0)
    }

    pub fn hedge(env: Env, id: u64) -> Option<Hedge> {
        env.storage().persistent().get(&DataKey::Hedge(id))
    }

    /// The owner's newest hedges (up to `MAX_LISTED`), newest first.
    pub fn hedges_of(env: Env, owner: Address) -> Vec<Hedge> {
        let ids: Vec<u64> = env.storage().persistent().get(&DataKey::Owner(owner)).unwrap_or(Vec::new(&env));
        let mut out = Vec::new(&env);
        for id in ids.iter().rev() {
            if let Some(h) = env.storage().persistent().get::<_, Hedge>(&DataKey::Hedge(id)) {
                out.push_back(h);
            }
        }
        out
    }

    /// Price a hedge without opening it. Fails as `open` would on a bad input.
    pub fn quote(env: Env, currency: Symbol, side: Side, notional: i128, tenor: u64, cap_bps: u32) -> Quote {
        let market = active_market(&env, &currency);
        price(&env, &currency, side, notional, tenor, cap_bps, &market)
    }

    // --- Hedging -------------------------------------------------------------

    /// Lock a rate. `limit` is the worst rate the owner accepts: the highest for
    /// `BuyUsd`, the lowest for `SellUsd`. Moves `margin` from the owner and
    /// reserves as much from the pool.
    pub fn open(
        env: Env,
        owner: Address,
        currency: Symbol,
        side: Side,
        notional: i128,
        tenor: u64,
        cap_bps: u32,
        limit: i128,
    ) -> u64 {
        owner.require_auth();
        let market = active_market(&env, &currency);
        let q = price(&env, &currency, side, notional, tenor, cap_bps, &market);
        let within = match side {
            Side::BuyUsd => q.rate <= limit,
            Side::SellUsd => q.rate >= limit,
        };
        if limit <= 0 || !within {
            panic_with_error!(&env, Error::RateMoved);
        }
        let mut pool = Self::pool(env.clone());
        if pool.free < q.margin {
            panic_with_error!(&env, Error::PoolExhausted);
        }

        token::Client::new(&env, &Self::token(env.clone())).transfer(&owner, env.current_contract_address(), &q.margin);
        pool.free -= q.margin;
        pool.reserved += q.margin;
        pool.collateral += q.margin;

        let store = env.storage().instance();
        let id: u64 = get(&env, &DataKey::NextId);
        store.set(&DataKey::NextId, &(id + 1));
        store.set(&DataKey::Pool, &pool);

        let now = env.ledger().timestamp();
        let hedge = Hedge {
            id,
            owner: owner.clone(),
            currency: currency.clone(),
            side,
            notional,
            spot: q.spot,
            rate: q.rate,
            margin: q.margin,
            opened_at: now,
            maturity: q.maturity,
            status: Status::Open,
            fixing: 0,
            fixed_at: 0,
            payout: 0,
        };
        let ttl = record_ttl(&env, q.maturity);
        let records = env.storage().persistent();
        records.set(&DataKey::Hedge(id), &hedge);
        records.extend_ttl(&DataKey::Hedge(id), ttl, ttl);

        let owner_key = DataKey::Owner(owner.clone());
        let mut ids: Vec<u64> = records.get(&owner_key).unwrap_or(Vec::new(&env));
        if ids.len() >= MAX_LISTED {
            ids.pop_front();
        }
        ids.push_back(id);
        records.set(&owner_key, &ids);
        records.extend_ttl(&owner_key, ttl, ttl);
        bump_instance(&env);

        HedgeOpened {
            id,
            owner,
            currency,
            side,
            notional,
            rate: q.rate,
            margin: q.margin,
            maturity: q.maturity,
        }
        .publish(&env);
        id
    }

    /// Settle a matured hedge at the oracle's fixing. Anyone may call it.
    pub fn settle(env: Env, id: u64) -> Hedge {
        let key = DataKey::Hedge(id);
        let mut hedge: Hedge = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or_else(|| panic_with_error!(&env, Error::HedgeNotFound));
        if hedge.status != Status::Open {
            panic_with_error!(&env, Error::HedgeClosed);
        }
        if env.ledger().timestamp() < hedge.maturity {
            panic_with_error!(&env, Error::NotMatured);
        }

        let payout = match fixing(&env, &hedge) {
            Fixing::Found(rate, at) => {
                hedge.fixing = rate;
                hedge.fixed_at = at;
                hedge.status = Status::Settled;
                settlement(hedge.side, hedge.notional, hedge.rate, rate, hedge.margin)
            }
            Fixing::Pending => panic_with_error!(&env, Error::NotFixedYet),
            Fixing::Missing => {
                hedge.status = Status::Voided;
                0
            }
        };
        hedge.payout = payout;

        let mut pool = Self::pool(env.clone());
        pool.reserved -= hedge.margin;
        pool.collateral -= hedge.margin;
        pool.free += hedge.margin - payout;

        // The result is recorded whatever happens to the transfer: an owner who
        // can't receive (no trustline, frozen) gets it later through `claim`.
        let to_owner = hedge.margin + payout;
        if to_owner > 0 {
            let token = token::Client::new(&env, &Self::token(env.clone()));
            let sent = matches!(token.try_transfer(&env.current_contract_address(), &hedge.owner, &to_owner), Ok(Ok(())));
            if !sent {
                hold(&env, &hedge.owner, to_owner);
                pool.owed += to_owner;
                PayoutHeld { owner: hedge.owner.clone(), amount: to_owner }.publish(&env);
            }
        }
        env.storage().instance().set(&DataKey::Pool, &pool);
        env.storage().persistent().set(&key, &hedge);
        bump_instance(&env);

        if hedge.status == Status::Settled {
            HedgeSettled { id, owner: hedge.owner.clone(), fixing: hedge.fixing, payout }.publish(&env);
        } else {
            HedgeVoided { id, owner: hedge.owner.clone() }.publish(&env);
        }
        hedge
    }

    /// Send `owner` what was held for it. Anyone may call it; the money only goes to the owner.
    pub fn claim(env: Env, owner: Address) -> i128 {
        let key = DataKey::Claim(owner.clone());
        let amount: i128 = env.storage().persistent().get(&key).unwrap_or(0);
        if amount <= 0 {
            panic_with_error!(&env, Error::NothingToClaim);
        }
        env.storage().persistent().remove(&key);
        let mut pool = Self::pool(env.clone());
        pool.owed -= amount;
        env.storage().instance().set(&DataKey::Pool, &pool);
        token::Client::new(&env, &Self::token(env.clone())).transfer(&env.current_contract_address(), &owner, &amount);
        bump_instance(&env);
        Claimed { owner, amount }.publish(&env);
        amount
    }

    // --- Operator ------------------------------------------------------------

    /// Name the next operator. It takes over only once it accepts.
    pub fn propose_admin(env: Env, new_admin: Address) {
        Self::admin(env.clone()).require_auth();
        env.storage().instance().set(&DataKey::PendingAdmin, &new_admin);
    }

    pub fn accept_admin(env: Env) {
        let pending: Address = env
            .storage()
            .instance()
            .get(&DataKey::PendingAdmin)
            .unwrap_or_else(|| panic_with_error!(&env, Error::NoPendingAdmin));
        pending.require_auth();
        let store = env.storage().instance();
        store.set(&DataKey::Admin, &pending);
        store.remove(&DataKey::PendingAdmin);
        AdminChanged { admin: pending }.publish(&env);
    }

    pub fn set_policy(env: Env, policy: Policy) {
        Self::admin(env.clone()).require_auth();
        validate_policy(&env, &policy);
        env.storage().instance().set(&DataKey::Policy, &policy);
    }

    /// Add or change a market. Applies to new hedges only.
    pub fn set_market(env: Env, currency: Symbol, market: Market) {
        Self::admin(env.clone()).require_auth();
        let policy = Self::policy(env.clone());
        // Carried over the longest tenor, the forward must stay well clear of zero.
        let carried = (market.carry_bps as i128).abs() * policy.max_tenor as i128;
        let valid = market.carry_bps.abs() <= MAX_CARRY_BPS
            && carried < BPS * YEAR / 2
            && market.spread_bps <= MAX_SPREAD_BPS
            && market.min_notional > 0
            && market.min_notional <= market.max_notional;
        if !valid {
            panic_with_error!(&env, Error::InvalidMarket);
        }
        let store = env.storage().instance();
        let mut currencies: Vec<Symbol> = get(&env, &DataKey::Currencies);
        if !currencies.contains(&currency) {
            currencies.push_back(currency.clone());
            store.set(&DataKey::Currencies, &currencies);
        }
        store.set(&DataKey::Market(currency.clone()), &market);
        bump_instance(&env);
        MarketSet { currency, market }.publish(&env);
    }

    /// Add liquidity from the operator.
    pub fn fund(env: Env, amount: i128) {
        let admin = Self::admin(env.clone());
        admin.require_auth();
        if amount <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        token::Client::new(&env, &Self::token(env.clone())).transfer(&admin, env.current_contract_address(), &amount);
        let mut pool = Self::pool(env.clone());
        pool.free += amount;
        env.storage().instance().set(&DataKey::Pool, &pool);
        bump_instance(&env);
        PoolFunded { amount, free: pool.free }.publish(&env);
    }

    /// Withdraw free liquidity. Reserved liquidity and margins stay put.
    pub fn withdraw(env: Env, amount: i128, to: Address) {
        Self::admin(env.clone()).require_auth();
        let mut pool = Self::pool(env.clone());
        if amount <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        if amount > pool.free {
            panic_with_error!(&env, Error::InsufficientFree);
        }
        pool.free -= amount;
        env.storage().instance().set(&DataKey::Pool, &pool);
        token::Client::new(&env, &Self::token(env.clone())).transfer(&env.current_contract_address(), &to, &amount);
        bump_instance(&env);
        PoolWithdrawn { amount, to, free: pool.free }.publish(&env);
    }

    /// Count dollars sent straight to the contract as free liquidity. Returns the amount added.
    pub fn absorb(env: Env) -> i128 {
        Self::admin(env.clone()).require_auth();
        let mut pool = Self::pool(env.clone());
        let balance = token::Client::new(&env, &Self::token(env.clone())).balance(&env.current_contract_address());
        let surplus = balance - (pool.free + pool.reserved + pool.collateral + pool.owed);
        if surplus > 0 {
            pool.free += surplus;
            env.storage().instance().set(&DataKey::Pool, &pool);
            bump_instance(&env);
            PoolFunded { amount: surplus, free: pool.free }.publish(&env);
        }
        surplus.max(0)
    }
}

// ---------------------------------------------------------------------------
// Pricing and settlement (pure, mirrored in src/hedge.ts).
// ---------------------------------------------------------------------------

/// Units of the currency per dollar, at `RATE_DECIMALS`, from an oracle price of
/// one unit of the currency in dollars at `decimals`.
pub fn to_rate(env: &Env, decimals: u32, price: i128) -> i128 {
    match rate_of(decimals, price) {
        Some(rate) => rate,
        None => panic_with_error!(env, Error::NoPrice),
    }
}

/// `to_rate` without panicking: None for a price that gives no usable rate.
fn rate_of(decimals: u32, price: i128) -> Option<i128> {
    if price <= 0 || decimals > 24 {
        return None;
    }
    let rate = 10i128.pow(decimals + RATE_DECIMALS) / price;
    (rate > 0).then_some(rate)
}

/// Spot carried over `tenor` seconds at `carry_bps` a year.
pub fn forward_rate(spot: i128, carry_bps: i32, tenor: u64) -> i128 {
    spot + spot * carry_bps as i128 * tenor as i128 / (BPS * YEAR)
}

/// The rate the business locks: the forward with the spread against it.
pub fn locked_rate(forward: i128, side: Side, spread_bps: u32) -> i128 {
    let spread = forward * spread_bps as i128 / BPS;
    match side {
        Side::BuyUsd => forward + spread,
        Side::SellUsd => forward - spread,
    }
}

/// What the business receives (positive) or pays (negative), within its margin.
/// Rounds toward the pool.
pub fn settlement(side: Side, notional: i128, rate: i128, fixing: i128, margin: i128) -> i128 {
    let diff = match side {
        Side::BuyUsd => fixing - rate,
        Side::SellUsd => rate - fixing,
    };
    match notional.checked_mul(diff) {
        Some(v) => v.div_euclid(fixing).clamp(-margin, margin),
        // Only an extreme fixing overflows, and the result is clamped to the margin anyway.
        None if diff > 0 => margin,
        None => -margin,
    }
}

enum Fixing {
    /// The rate and when the oracle recorded it.
    Found(i128, u64),
    /// The oracle hasn't reached the fixing yet.
    Pending,
    /// The oracle has passed the window without a usable record.
    Missing,
}

/// The fixing: the oracle's record at maturity, or the first one within
/// `FIXING_WINDOW` periods after it. The oracle only appends, so this is the same
/// answer whenever it is asked, as long as the oracle still keeps those records.
fn fixing(env: &Env, hedge: &Hedge) -> Fixing {
    let oracle = PriceOracleClient::new(env, &get(env, &DataKey::Oracle));
    let asset = Asset::Other(hedge.currency.clone());
    let latest = match oracle.lastprice(&asset) {
        Some(r) if r.timestamp >= hedge.maturity => r.timestamp,
        _ => return Fixing::Pending,
    };
    let resolution = (oracle.resolution() as u64).max(1);
    let decimals = oracle.decimals();
    let last_in_window = hedge.maturity + FIXING_WINDOW * resolution;
    let mut at = hedge.maturity;
    while at <= latest && at <= last_in_window {
        let record = oracle.price(&asset, &at).filter(|r| r.timestamp == at);
        if let Some(rate) = record.and_then(|r| rate_of(decimals, r.price)) {
            return Fixing::Found(rate, at);
        }
        at += resolution;
    }
    if latest >= last_in_window {
        Fixing::Missing
    } else {
        Fixing::Pending
    }
}

/// Holds `amount` for `owner` until it claims it.
fn hold(env: &Env, owner: &Address, amount: i128) {
    let key = DataKey::Claim(owner.clone());
    let held: i128 = env.storage().persistent().get(&key).unwrap_or(0);
    env.storage().persistent().set(&key, &(held + amount));
    let ttl = DAY_LEDGERS.saturating_mul(120).min(env.storage().max_ttl());
    env.storage().persistent().extend_ttl(&key, ttl, ttl);
}

fn price(env: &Env, currency: &Symbol, side: Side, notional: i128, tenor: u64, cap_bps: u32, market: &Market) -> Quote {
    let policy: Policy = get(env, &DataKey::Policy);
    if notional < market.min_notional || notional > market.max_notional {
        panic_with_error!(env, Error::InvalidAmount);
    }
    if tenor < policy.min_tenor || tenor > policy.max_tenor {
        panic_with_error!(env, Error::InvalidTenor);
    }
    if cap_bps < policy.min_cap_bps || cap_bps > policy.max_cap_bps {
        panic_with_error!(env, Error::InvalidCap);
    }
    let oracle = PriceOracleClient::new(env, &get(env, &DataKey::Oracle));
    let last = oracle
        .lastprice(&Asset::Other(currency.clone()))
        .filter(|r| r.price > 0)
        .unwrap_or_else(|| panic_with_error!(env, Error::NoPrice));
    let now = env.ledger().timestamp();
    if last.timestamp + policy.max_age < now {
        panic_with_error!(env, Error::StalePrice);
    }
    let spot = to_rate(env, oracle.decimals(), last.price);
    let forward = forward_rate(spot, market.carry_bps, tenor);
    let rate = locked_rate(forward, side, market.spread_bps);
    if forward <= 0 || rate <= 0 {
        panic_with_error!(env, Error::RateOutOfRange);
    }
    let resolution = (oracle.resolution() as u64).max(1);
    let maturity = (now + tenor).div_ceil(resolution) * resolution;
    let margin = notional * cap_bps as i128 / BPS;
    if margin <= 0 {
        panic_with_error!(env, Error::InvalidAmount);
    }
    Quote {
        spot,
        spot_at: last.timestamp,
        forward,
        rate,
        margin,
        maturity,
    }
}

fn active_market(env: &Env, currency: &Symbol) -> Market {
    let market: Market = env
        .storage()
        .instance()
        .get(&DataKey::Market(currency.clone()))
        .unwrap_or_else(|| panic_with_error!(env, Error::MarketNotFound));
    if !market.active {
        panic_with_error!(env, Error::MarketClosed);
    }
    market
}

fn validate_policy(env: &Env, p: &Policy) {
    let valid = p.min_tenor > 0
        && p.min_tenor <= p.max_tenor
        && p.max_tenor <= MAX_TENOR
        && p.max_age > 0
        && p.min_cap_bps > 0
        && p.min_cap_bps <= p.max_cap_bps
        && (p.max_cap_bps as i128) <= BPS;
    if !valid {
        panic_with_error!(env, Error::InvalidPolicy);
    }
}

/// Ledgers a hedge record must live: past its maturity by a month, within the network's limit.
fn record_ttl(env: &Env, maturity: u64) -> u32 {
    let until = maturity.saturating_sub(env.ledger().timestamp()) / 5;
    let wanted = u32::try_from(until).unwrap_or(u32::MAX).saturating_add(RECORD_AFTER_MATURITY_LEDGERS);
    wanted.min(env.storage().max_ttl())
}

fn bump_instance(env: &Env) {
    let to = INSTANCE_TTL_EXTEND_TO.min(env.storage().max_ttl());
    env.storage().instance().extend_ttl(INSTANCE_TTL_THRESHOLD.min(to), to);
}

fn get<T: soroban_sdk::TryFromVal<Env, soroban_sdk::Val>>(env: &Env, key: &DataKey) -> T {
    env.storage().instance().get(key).unwrap()
}
