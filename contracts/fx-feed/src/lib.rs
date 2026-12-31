#![no_std]
//! # FX Feed
//!
//! Re-publishes a slow price feed on the 5-minute grid the FX Pools read. It is for an
//! asset whose price moves slowly and predictably, such as a tokenized Treasury fund
//! (Ondo's USDY accrues about 0.01% a day). A business can then hold that fund instead
//! of idle dollars and sell it to pay a supplier, at a price the pool can trust.
//!
//! **Why an adapter.** An FX Pool refuses a price older than its `max_age` (at most an
//! hour) and needs the record one resolution before the latest, so that it can stop on a
//! jump. RedStone's USDY/USD feed on Stellar publishes on a 0.5% move or every 12 hours,
//! and has no record at those 5-minute steps. Read directly, it would keep the pool
//! closed. This contract answers the pool's questions from the source's records:
//!
//! ```text
//! lastprice(asset)  = the source's record in effect at the latest grid time t,
//!                     stamped t, while t - its source time <= max_age
//! price(asset, t)   = the same, for an earlier grid time t
//! ```
//!
//! Freshness moves to where it belongs: the pool sees a 5-minute-old stamp, and the
//! feed stops answering once the source's own record is older than `max_age` (its
//! heartbeat plus a margin). Within that, a price changes only when the source
//! publishes, so the pool's jump breaker compares one source record with the last.
//!
//! **Two sources.**
//! - `Source::Oracle` reads a SEP-40 oracle on the same network live, in any decimals
//!   (RedStone's uses 8). Nothing is pushed and nobody can set the price. Just after the
//!   source publishes, the previous grid record is unknown and the pool waits until the
//!   next grid time, at most one resolution.
//! - `Source::Pushed` is for a network the source isn't on (USDY has no testnet feed).
//!   The operator copies each of the source's records with its own timestamp (`push`).
//!   Each must be newer than the last and within `max_step_bps` of it, so a wrong push
//!   moves the price by at most one step, and the pool's breakers still apply.
//!
//! The operator (the admin) sets `max_age` and `max_step_bps`; it can't change the
//! asset, decimals, resolution or source, which are fixed when the contract is created.
//! A new operator must accept the role (`propose_admin`, `accept_admin`).

use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, panic_with_error, vec, Address, Env,
    Symbol, Vec,
};

#[cfg(test)]
mod test;

/// Basis points in 100%.
pub const BPS: i128 = 10_000;
/// The most decimals a feed or its source may use.
pub const MAX_DECIMALS: u32 = 18;
/// The most records `prices` returns.
pub const MAX_RECORDS: u32 = 20;
/// The longest `max_age`: a week.
pub const MAX_AGE_LIMIT: u64 = 7 * 86_400;

const DAY_LEDGERS: u32 = 17_280;
const INSTANCE_TTL_THRESHOLD: u32 = DAY_LEDGERS * 30;
const INSTANCE_TTL_EXTEND_TO: u32 = DAY_LEDGERS * 90;

// ---------------------------------------------------------------------------
// SEP-40 types (match Reflector's and the FX Pool's).
// ---------------------------------------------------------------------------

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contractclient(name = "SourceOracleClient")]
pub trait SourceOracle {
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
    fn decimals(env: Env) -> u32;
}

// ---------------------------------------------------------------------------
// Types.
// ---------------------------------------------------------------------------

/// Where the feed's records come from.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Source {
    /// The operator copies each source record (`push`), for a network the source isn't on.
    Pushed,
    /// Read live from a SEP-40 oracle on this network: its address, and the asset as it names it.
    Oracle(Address, Asset),
}

/// The feed's terms, set by the operator.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FeedConfig {
    /// The oldest source record the feed re-publishes, in seconds: the source's heartbeat plus a margin.
    pub max_age: u64,
    /// The largest move between two pushed records, in basis points.
    pub max_step_bps: u32,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    PendingAdmin,
    Symbol,
    Decimals,
    Resolution,
    Source,
    Config,
    /// The newest pushed record, and the one before it.
    Latest,
    Previous,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// The price is not positive.
    InvalidPrice = 1,
    /// The record is in the future, or not newer than the last one pushed.
    InvalidTimestamp = 2,
    /// The record moves the price by more than `max_step_bps` from the last one.
    StepTooLarge = 3,
    InvalidConfig = 4,
    NoPendingAdmin = 5,
    /// This feed reads an oracle, so nothing can be pushed to it.
    NotPushed = 6,
}

#[contractevent(topics = ["pushed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Pushed {
    pub price: i128,
    pub timestamp: u64,
}

#[contractevent(topics = ["config_set"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ConfigSet {
    pub config: FeedConfig,
}

#[contractevent(topics = ["admin_changed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminChanged {
    pub admin: Address,
}

// ---------------------------------------------------------------------------
// Contract.
// ---------------------------------------------------------------------------

#[contract]
pub struct FxFeed;

#[contractimpl]
impl FxFeed {
    /// `symbol` is the asset's code in this feed (`Asset::Other`), e.g. USDY; prices are in
    /// US dollars with `decimals` decimals, on a grid of `resolution` seconds.
    pub fn __constructor(env: Env, admin: Address, symbol: Symbol, decimals: u32, resolution: u32, source: Source, config: FeedConfig) {
        if decimals > MAX_DECIMALS || resolution == 0 || resolution > 86_400 {
            panic_with_error!(&env, Error::InvalidConfig);
        }
        validate(&env, &config);
        let s = env.storage().instance();
        s.set(&DataKey::Admin, &admin);
        s.set(&DataKey::Symbol, &symbol);
        s.set(&DataKey::Decimals, &decimals);
        s.set(&DataKey::Resolution, &resolution);
        s.set(&DataKey::Source, &source);
        s.set(&DataKey::Config, &config);
        bump_instance(&env);
    }

    // --- SEP-40 reads ------------------------------------------------------------

    pub fn base(env: Env) -> Asset {
        Asset::Other(Symbol::new(&env, "USD"))
    }

    pub fn assets(env: Env) -> Vec<Asset> {
        vec![&env, Asset::Other(get(&env, &DataKey::Symbol))]
    }

    pub fn decimals(env: Env) -> u32 {
        get(&env, &DataKey::Decimals)
    }

    pub fn resolution(env: Env) -> u32 {
        get(&env, &DataKey::Resolution)
    }

    /// The latest grid time.
    pub fn last_timestamp(env: Env) -> u64 {
        slot(&env, env.ledger().timestamp())
    }

    /// The source's record in effect at the latest grid time, stamped with that time.
    /// None once the record is older than `max_age`, or for another asset.
    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        if !is_ours(&env, &asset) {
            return None;
        }
        at(&env, slot(&env, env.ledger().timestamp()))
    }

    /// The same at an earlier time, rounded down to the grid. None for a future time.
    pub fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData> {
        if !is_ours(&env, &asset) || timestamp > env.ledger().timestamp() {
            return None;
        }
        at(&env, slot(&env, timestamp))
    }

    /// Up to `records` grid records, newest first, stopping at the first time with none.
    pub fn prices(env: Env, asset: Asset, records: u32) -> Option<Vec<PriceData>> {
        if !is_ours(&env, &asset) {
            return None;
        }
        let resolution = Self::resolution(env.clone()) as u64;
        let mut t = slot(&env, env.ledger().timestamp());
        let mut out = Vec::new(&env);
        for _ in 0..records.min(MAX_RECORDS) {
            let Some(record) = at(&env, t) else { break };
            out.push_back(record);
            let Some(earlier) = t.checked_sub(resolution) else { break };
            t = earlier;
        }
        (!out.is_empty()).then_some(out)
    }

    // --- The feed's own reads ----------------------------------------------------

    pub fn admin(env: Env) -> Address {
        get(&env, &DataKey::Admin)
    }

    pub fn config(env: Env) -> FeedConfig {
        get(&env, &DataKey::Config)
    }

    pub fn source(env: Env) -> Source {
        get(&env, &DataKey::Source)
    }

    /// The source's latest record as the source published it (its own timestamp), in this
    /// feed's decimals, whatever its age.
    pub fn source_price(env: Env) -> Option<PriceData> {
        match Self::source(env.clone()) {
            Source::Pushed => env.storage().instance().get(&DataKey::Latest),
            Source::Oracle(oracle, asset) => read_source(&env, &oracle, &asset),
        }
    }

    // --- Operator ----------------------------------------------------------------

    /// Copies one of the source's records, with the source's own timestamp.
    pub fn push(env: Env, price: i128, timestamp: u64) {
        require_admin(&env);
        if Self::source(env.clone()) != Source::Pushed {
            panic_with_error!(&env, Error::NotPushed);
        }
        if price <= 0 {
            panic_with_error!(&env, Error::InvalidPrice);
        }
        if timestamp > env.ledger().timestamp() {
            panic_with_error!(&env, Error::InvalidTimestamp);
        }
        let s = env.storage().instance();
        if let Some(latest) = s.get::<_, PriceData>(&DataKey::Latest) {
            if timestamp <= latest.timestamp {
                panic_with_error!(&env, Error::InvalidTimestamp);
            }
            let config = Self::config(env.clone());
            // |price - latest| / latest > max_step, without dividing.
            let step = (price - latest.price).checked_abs().and_then(|d| d.checked_mul(BPS));
            let allowed = latest.price.checked_mul(config.max_step_bps as i128);
            match (step, allowed) {
                (Some(step), Some(allowed)) if step <= allowed => {}
                _ => panic_with_error!(&env, Error::StepTooLarge),
            }
            s.set(&DataKey::Previous, &latest);
        }
        s.set(&DataKey::Latest, &PriceData { price, timestamp });
        Pushed { price, timestamp }.publish(&env);
        bump_instance(&env);
    }

    pub fn set_config(env: Env, config: FeedConfig) {
        require_admin(&env);
        validate(&env, &config);
        env.storage().instance().set(&DataKey::Config, &config);
        ConfigSet { config }.publish(&env);
        bump_instance(&env);
    }

    pub fn propose_admin(env: Env, admin: Address) {
        require_admin(&env);
        env.storage().instance().set(&DataKey::PendingAdmin, &admin);
        bump_instance(&env);
    }

    pub fn accept_admin(env: Env) {
        let s = env.storage().instance();
        let Some(next) = s.get::<_, Address>(&DataKey::PendingAdmin) else {
            panic_with_error!(&env, Error::NoPendingAdmin);
        };
        next.require_auth();
        s.set(&DataKey::Admin, &next);
        s.remove(&DataKey::PendingAdmin);
        AdminChanged { admin: next }.publish(&env);
        bump_instance(&env);
    }
}

// ---------------------------------------------------------------------------
// Records.
// ---------------------------------------------------------------------------

/// `t` rounded down to the grid.
fn slot(env: &Env, t: u64) -> u64 {
    let resolution: u32 = get(env, &DataKey::Resolution);
    t - t % resolution as u64
}

fn is_ours(env: &Env, asset: &Asset) -> bool {
    *asset == Asset::Other(get(env, &DataKey::Symbol))
}

/// The record in effect at grid time `t`, stamped `t`, if it is no older than `max_age`.
fn at(env: &Env, t: u64) -> Option<PriceData> {
    let record = in_effect(env, t)?;
    let config: FeedConfig = get(env, &DataKey::Config);
    (t - record.timestamp <= config.max_age).then_some(PriceData { price: record.price, timestamp: t })
}

/// The newest source record published at or before `t`.
fn in_effect(env: &Env, t: u64) -> Option<PriceData> {
    match get::<Source>(env, &DataKey::Source) {
        Source::Pushed => {
            let s = env.storage().instance();
            let latest = s.get::<_, PriceData>(&DataKey::Latest)?;
            if latest.timestamp <= t {
                return Some(latest);
            }
            s.get::<_, PriceData>(&DataKey::Previous).filter(|p| p.timestamp <= t)
        }
        // Only the source's latest record is known; before it, nothing is.
        Source::Oracle(oracle, asset) => read_source(env, &oracle, &asset).filter(|r| r.timestamp <= t),
    }
}

/// The source oracle's latest record in this feed's decimals. A source that fails to
/// answer, or answers with no usable price, gives none: the pool then refuses to swap.
fn read_source(env: &Env, oracle: &Address, asset: &Asset) -> Option<PriceData> {
    let client = SourceOracleClient::new(env, oracle);
    let from = client.try_decimals().ok()?.ok()?;
    let record = client.try_lastprice(asset).ok()?.ok()??;
    let price = scale(record.price, from, get(env, &DataKey::Decimals))?;
    (price > 0).then_some(PriceData { price, timestamp: record.timestamp })
}

/// `price` with `from` decimals expressed with `to` decimals, rounded down. None if it overflows.
pub fn scale(price: i128, from: u32, to: u32) -> Option<i128> {
    if from > MAX_DECIMALS || to > MAX_DECIMALS {
        return None;
    }
    if to >= from {
        price.checked_mul(10i128.pow(to - from))
    } else {
        Some(price / 10i128.pow(from - to))
    }
}

// ---------------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------------

fn validate(env: &Env, c: &FeedConfig) {
    let ok = c.max_age > 0 && c.max_age <= MAX_AGE_LIMIT && c.max_step_bps > 0 && c.max_step_bps <= 5_000;
    if !ok {
        panic_with_error!(env, Error::InvalidConfig);
    }
}

fn require_admin(env: &Env) {
    let admin: Address = get(env, &DataKey::Admin);
    admin.require_auth();
}

fn bump_instance(env: &Env) {
    let to = INSTANCE_TTL_EXTEND_TO.min(env.storage().max_ttl());
    env.storage().instance().extend_ttl(INSTANCE_TTL_THRESHOLD.min(to), to);
}

fn get<T: soroban_sdk::TryFromVal<Env, soroban_sdk::Val>>(env: &Env, key: &DataKey) -> T {
    env.storage().instance().get(key).unwrap()
}
