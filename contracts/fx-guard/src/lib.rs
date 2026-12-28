#![no_std]
//! # FX Guard
//!
//! An on-chain reference rate for stablecoin FX on Stellar.
//!
//! The guard reads several SEP-40 price oracles of two kinds: **official** feeds
//! (the exchange rate between the currencies the coins track, e.g. Reflector's FX
//! oracle) and **market** feeds (what the coins themselves trade at, e.g.
//! Reflector's CEX/DEX oracle, or its Stellar DEX oracle read as the median of the
//! last hour of prices). It drops stale readings and answers with the median
//! market rate, bounded by the official rate:
//!
//! 1. a market feed whose latest price jumped too far from its own recent median
//!    means the market is moving, so there is no answer (`MarketMoving`);
//! 2. the feeds the rate comes from must agree within the policy's spread;
//! 3. the market may sit at most the pair's `max_basis_bps` from the official
//!    rate (`BasisTooWide`), which bounds a manipulated or depegged market.
//!
//! A pair configured with both kinds of feed answers only while at least one
//! feed of each kind is fresh, so the basis bound can't be skipped.
//!
//! A pair with no market feed uses the median official rate. Callers turn the
//! answer into a hard floor for a swap: the
//! `floor` value becomes `destMin` on a Stellar path payment (or `amount_out_min`
//! on an AMM swap), so a bad fill fails on-chain instead of settling.
//!
//! Rates are expressed as "units of `to` per unit of `from`", scaled by
//! [`RATE_SCALE`]. Both assets are assumed to use the same number of decimals
//! (true for Stellar classic assets, which all use 7).

use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, Address, Env, Symbol, Vec,
};

/// Fixed-point scale for rates (1e14, the precision Reflector uses).
pub const RATE_SCALE: i128 = 100_000_000_000_000;
/// Basis points in 100%.
pub const BPS: i128 = 10_000;
/// Upper bound on feeds per pair, to keep reads cheap and bounded.
pub const MAX_FEEDS: u32 = 8;
/// Upper bound on price records a windowed feed reads.
pub const MAX_RECORDS: u32 = 24;

const PAIR_TTL_THRESHOLD: u32 = 17_280 * 30; // ~30 days of ledgers
const PAIR_TTL_EXTEND_TO: u32 = 17_280 * 90; // ~90 days of ledgers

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
    fn prices(env: Env, asset: Asset, records: u32) -> Option<Vec<PriceData>>;
    fn decimals(env: Env) -> u32;
}

// ---------------------------------------------------------------------------
// Guard types.
// ---------------------------------------------------------------------------

/// An asset as an oracle names it.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum FeedAsset {
    /// The oracle's base asset (USD for Reflector's FX and CEX/DEX oracles,
    /// USDC for its Stellar DEX oracle), whose price is 1 by definition.
    Base,
    /// A ticker, e.g. `EUR` or `EURC`.
    Other(Symbol),
    /// A Stellar asset contract.
    Stellar(Address),
}

/// What a feed measures.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum FeedKind {
    /// The exchange rate between the currencies the coins track.
    Official,
    /// What the coins themselves trade at.
    Market,
}

/// One price source for a pair.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Feed {
    pub oracle: Address,
    pub from: FeedAsset,
    pub to: FeedAsset,
    pub kind: FeedKind,
    /// 1: the latest price. More: the median of that many recent records, with
    /// the latest record checked against it.
    pub records: u32,
}

/// A pair's feeds and its own limits.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PairConfig {
    pub feeds: Vec<Feed>,
    /// Largest distance between the market rate and the official rate.
    pub max_basis_bps: u32,
    /// Largest move of a windowed market feed's latest price from its median.
    pub max_jump_bps: u32,
}

/// Limits every answer must respect.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Policy {
    /// Maximum age of an oracle reading, in seconds.
    pub max_age: u64,
    /// Maximum disagreement between the highest and lowest fresh feed.
    pub max_spread_bps: u32,
    /// Minimum number of fresh feeds required to answer.
    pub min_feeds: u32,
    /// Largest slippage tolerance a caller may ask for.
    pub max_tolerance_bps: u32,
}

/// The guard's answer for a pair.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Reference {
    /// Units of `to` per unit of `from`, scaled by `RATE_SCALE`: the median
    /// market rate, or the median official rate when the pair has no market feed.
    pub rate: i128,
    pub feeds_used: u32,
    /// Disagreement between the feeds the rate came from.
    pub spread_bps: u32,
    pub oldest_timestamp: u64,
    pub market_rate: Option<i128>,
    pub official_rate: Option<i128>,
    /// (market - official) / official, when both exist.
    pub basis_bps: Option<i128>,
    /// Largest move of a windowed market feed's latest price from its median.
    pub jump_bps: Option<u32>,
}

/// Result of checking a proposed fill against the reference.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Verdict {
    pub ok: bool,
    pub min_out: i128,
    /// Signed difference between the fill and the reference rate, in bps.
    pub deviation_bps: i128,
    pub reference: Reference,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    Policy,
    Pair(Symbol, Symbol),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    PairNotFound = 1,
    NotEnoughFreshFeeds = 2,
    SpreadTooWide = 3,
    ToleranceTooHigh = 4,
    InvalidAmount = 5,
    InvalidPolicy = 6,
    InvalidFeeds = 7,
    /// The market rate is too far from the official rate.
    BasisTooWide = 8,
    /// A market feed's latest price jumped too far from its recent median.
    MarketMoving = 9,
}

#[contractevent(topics = ["pair_set"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PairSet {
    #[topic]
    pub from: Symbol,
    #[topic]
    pub to: Symbol,
    pub feeds: u32,
}

#[contractevent(topics = ["pair_removed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PairRemoved {
    #[topic]
    pub from: Symbol,
    #[topic]
    pub to: Symbol,
}

#[contractevent(topics = ["policy_set"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PolicySet {
    pub policy: Policy,
}

// ---------------------------------------------------------------------------
// Contract.
// ---------------------------------------------------------------------------

#[contract]
pub struct FxGuard;

#[contractimpl]
impl FxGuard {
    pub fn __constructor(env: Env, admin: Address, policy: Policy) {
        validate_policy(&env, &policy);
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Policy, &policy);
    }

    pub fn admin(env: Env) -> Address {
        read_admin(&env)
    }

    pub fn policy(env: Env) -> Policy {
        read_policy(&env)
    }

    pub fn set_admin(env: Env, new_admin: Address) {
        read_admin(&env).require_auth();
        env.storage().instance().set(&DataKey::Admin, &new_admin);
    }

    pub fn set_policy(env: Env, policy: Policy) {
        read_admin(&env).require_auth();
        validate_policy(&env, &policy);
        env.storage().instance().set(&DataKey::Policy, &policy);
        PolicySet { policy }.publish(&env);
    }

    /// Configure the feeds and limits for `from` -> `to`. Symbols are the
    /// caller's asset codes (for example `USDC`, `EURC`), not oracle symbols.
    pub fn set_pair(env: Env, from: Symbol, to: Symbol, config: PairConfig) {
        read_admin(&env).require_auth();
        let feeds = &config.feeds;
        let limits_ok = (config.max_basis_bps as i128) < BPS && (config.max_jump_bps as i128) < BPS;
        if feeds.is_empty() || feeds.len() > MAX_FEEDS || !limits_ok {
            panic_with_error!(&env, Error::InvalidFeeds);
        }
        for feed in feeds.iter() {
            let both_base = feed.from == FeedAsset::Base && feed.to == FeedAsset::Base;
            if both_base || feed.records == 0 || feed.records > MAX_RECORDS {
                panic_with_error!(&env, Error::InvalidFeeds);
            }
        }
        let key = DataKey::Pair(from.clone(), to.clone());
        env.storage().persistent().set(&key, &config);
        env.storage()
            .persistent()
            .extend_ttl(&key, PAIR_TTL_THRESHOLD, PAIR_TTL_EXTEND_TO);
        PairSet { from, to, feeds: feeds.len() }.publish(&env);
    }

    pub fn remove_pair(env: Env, from: Symbol, to: Symbol) {
        read_admin(&env).require_auth();
        env.storage()
            .persistent()
            .remove(&DataKey::Pair(from.clone(), to.clone()));
        PairRemoved { from, to }.publish(&env);
    }

    pub fn pair(env: Env, from: Symbol, to: Symbol) -> PairConfig {
        read_pair(&env, &from, &to)
    }

    /// The market rate bounded by the official rate, or an error if the
    /// sources are stale, moving or disagree.
    pub fn reference(env: Env, from: Symbol, to: Symbol) -> Reference {
        let policy = read_policy(&env);
        compute_reference(&env, &policy, &read_pair(&env, &from, &to))
    }

    /// Minimum acceptable output for `amount_in` at `tolerance_bps` below the
    /// reference rate. Use it as `destMin` / `amount_out_min`.
    pub fn floor(env: Env, from: Symbol, to: Symbol, amount_in: i128, tolerance_bps: u32) -> i128 {
        let policy = read_policy(&env);
        check_tolerance(&env, &policy, tolerance_bps);
        let reference = compute_reference(&env, &policy, &read_pair(&env, &from, &to));
        min_out(&env, amount_in, reference.rate, tolerance_bps)
    }

    /// Check a proposed fill. Returns a verdict instead of failing, so a caller
    /// can show why a route was rejected.
    pub fn check(
        env: Env,
        from: Symbol,
        to: Symbol,
        amount_in: i128,
        amount_out: i128,
        tolerance_bps: u32,
    ) -> Verdict {
        let policy = read_policy(&env);
        check_tolerance(&env, &policy, tolerance_bps);
        if amount_out < 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        let reference = compute_reference(&env, &policy, &read_pair(&env, &from, &to));
        let floor = min_out(&env, amount_in, reference.rate, tolerance_bps);
        let deviation_bps = deviation_bps(&env, amount_in, amount_out, reference.rate);
        Verdict {
            ok: amount_out >= floor,
            min_out: floor,
            deviation_bps,
            reference,
        }
    }
}

// ---------------------------------------------------------------------------
// Internals.
// ---------------------------------------------------------------------------

fn read_admin(env: &Env) -> Address {
    env.storage().instance().get(&DataKey::Admin).unwrap()
}

fn read_policy(env: &Env) -> Policy {
    env.storage().instance().get(&DataKey::Policy).unwrap()
}

fn read_pair(env: &Env, from: &Symbol, to: &Symbol) -> PairConfig {
    let key = DataKey::Pair(from.clone(), to.clone());
    match env.storage().persistent().get(&key) {
        Some(feeds) => feeds,
        None => panic_with_error!(env, Error::PairNotFound),
    }
}

fn validate_policy(env: &Env, policy: &Policy) {
    let valid = policy.max_age > 0
        && policy.min_feeds >= 1
        && policy.min_feeds <= MAX_FEEDS
        && (policy.max_spread_bps as i128) < BPS
        && (policy.max_tolerance_bps as i128) < BPS;
    if !valid {
        panic_with_error!(env, Error::InvalidPolicy);
    }
}

fn check_tolerance(env: &Env, policy: &Policy, tolerance_bps: u32) {
    if tolerance_bps > policy.max_tolerance_bps {
        panic_with_error!(env, Error::ToleranceTooHigh);
    }
}

const RECORDS: usize = MAX_RECORDS as usize;
const FEEDS: usize = MAX_FEEDS as usize;

/// Price records for one side of a feed, newest first, as (price, timestamp).
/// The base asset is one constant record with no timestamp.
fn side_records(
    oracle: &PriceOracleClient,
    asset: &FeedAsset,
    decimals: u32,
    records: u32,
    out: &mut [(i128, u64); RECORDS],
) -> Option<usize> {
    let sep40 = match asset {
        FeedAsset::Base => {
            out[0] = (10i128.checked_pow(decimals)?, u64::MAX);
            return Some(1);
        }
        FeedAsset::Other(symbol) => Asset::Other(symbol.clone()),
        FeedAsset::Stellar(address) => Asset::Stellar(address.clone()),
    };
    if records <= 1 {
        return match oracle.try_lastprice(&sep40) {
            Ok(Ok(Some(p))) if p.price > 0 => {
                out[0] = (p.price, p.timestamp);
                Some(1)
            }
            _ => None,
        };
    }
    let list = match oracle.try_prices(&sep40, &records) {
        Ok(Ok(Some(list))) => list,
        _ => return None,
    };
    let mut n = 0;
    for p in list.iter() {
        if n == RECORDS {
            break;
        }
        if p.price <= 0 {
            return None;
        }
        out[n] = (p.price, p.timestamp);
        n += 1;
    }
    if n == 0 {
        return None;
    }
    out[..n].sort_unstable_by(|a, b| b.1.cmp(&a.1));
    Some(n)
}

fn median_of(values: &mut [i128]) -> i128 {
    values.sort_unstable();
    let n = values.len();
    if n % 2 == 1 {
        values[n / 2]
    } else {
        (values[n / 2 - 1] + values[n / 2]) / 2
    }
}

/// One fresh-or-not reading of a feed.
struct Reading {
    rate: i128,
    /// The newest record's rate, for windowed feeds.
    spot: Option<i128>,
    timestamp: u64,
}

/// Rate for one feed: the latest price, or for a windowed feed the median of the
/// per-record rates (records of the two sides paired newest first). `None` if
/// the oracle can't answer.
fn read_feed(env: &Env, feed: &Feed) -> Option<Reading> {
    let oracle = PriceOracleClient::new(env, &feed.oracle);
    let decimals = match oracle.try_decimals() {
        Ok(Ok(d)) if d <= 18 => d,
        _ => return None,
    };
    let records = feed.records.max(1);
    let mut from = [(0i128, 0u64); RECORDS];
    let mut to = [(0i128, 0u64); RECORDS];
    let nf = side_records(&oracle, &feed.from, decimals, records, &mut from)?;
    let nt = side_records(&oracle, &feed.to, decimals, records, &mut to)?;
    let n = nf.max(nt);
    let mut rates = [0i128; RECORDS];
    for i in 0..n {
        let rate = from[i.min(nf - 1)].0.checked_mul(RATE_SCALE)? / to[i.min(nt - 1)].0;
        if rate <= 0 {
            return None;
        }
        rates[i] = rate;
    }
    let timestamp = from[0].1.min(to[0].1);
    if timestamp == u64::MAX {
        return None;
    }
    let spot = rates[0];
    if records > 1 {
        Some(Reading { rate: median_of(&mut rates[..n]), spot: Some(spot), timestamp })
    } else {
        Some(Reading { rate: spot, spot: None, timestamp })
    }
}

fn compute_reference(env: &Env, policy: &Policy, config: &PairConfig) -> Reference {
    let now = env.ledger().timestamp();
    // Fresh readings in feed order: (rate, is_market, spot).
    let mut fresh = [(0i128, false, None::<i128>); FEEDS];
    let mut count: usize = 0;
    let mut oldest = u64::MAX;
    for feed in config.feeds.iter() {
        if count == FEEDS {
            break;
        }
        if let Some(r) = read_feed(env, &feed) {
            if now.saturating_sub(r.timestamp) <= policy.max_age {
                fresh[count] = (r.rate, feed.kind == FeedKind::Market, r.spot);
                count += 1;
                oldest = oldest.min(r.timestamp);
            }
        }
    }
    if (count as u32) < policy.min_feeds {
        panic_with_error!(env, Error::NotEnoughFreshFeeds);
    }
    // A pair configured with both kinds of feed needs a fresh one of each.
    // Otherwise a stale official feed would drop the basis bound, and stale
    // market feeds would let a depegged coin trade at the official rate.
    let fresh_market = fresh[..count].iter().any(|f| f.1);
    let fresh_official = fresh[..count].iter().any(|f| !f.1);
    let has_market = config.feeds.iter().any(|f| f.kind == FeedKind::Market);
    let has_official = config.feeds.iter().any(|f| f.kind == FeedKind::Official);
    if (has_market && !fresh_market) || (has_official && !fresh_official) {
        panic_with_error!(env, Error::NotEnoughFreshFeeds);
    }

    let mut jump: Option<i128> = None;
    for &(rate, is_market, spot) in fresh[..count].iter() {
        if let (true, Some(spot)) = (is_market, spot) {
            if spot <= 0 {
                continue;
            }
            let j = (spot - rate).abs() * BPS / rate;
            if jump.map_or(true, |m| j > m) {
                jump = Some(j);
            }
            if j > config.max_jump_bps as i128 {
                panic_with_error!(env, Error::MarketMoving);
            }
        }
    }

    let mut market = [0i128; FEEDS];
    let mut official = [0i128; FEEDS];
    let (mut nm, mut no) = (0usize, 0usize);
    for &(rate, is_market, _) in fresh[..count].iter() {
        if is_market {
            market[nm] = rate;
            nm += 1;
        } else {
            official[no] = rate;
            no += 1;
        }
    }
    // Each kind's feeds must agree within the policy's spread. The reported
    // spread is that of the feeds the rate comes from.
    let official_spread = spread_of(&official[..no]);
    let spread_bps = if nm > 0 { spread_of(&market[..nm]) } else { official_spread };
    if spread_bps > policy.max_spread_bps as i128 || official_spread > policy.max_spread_bps as i128 {
        panic_with_error!(env, Error::SpreadTooWide);
    }

    let market_rate = if nm > 0 { Some(median_of(&mut market[..nm])) } else { None };
    let official_rate = if no > 0 { Some(median_of(&mut official[..no])) } else { None };
    let mut basis_bps = None;
    if let (Some(m), Some(o)) = (market_rate, official_rate) {
        let basis = (m - o) * BPS / o;
        if basis.abs() > config.max_basis_bps as i128 {
            panic_with_error!(env, Error::BasisTooWide);
        }
        basis_bps = Some(basis);
    }

    Reference {
        rate: market_rate.or(official_rate).unwrap(),
        feeds_used: count as u32,
        spread_bps: spread_bps as u32,
        oldest_timestamp: oldest,
        market_rate,
        official_rate,
        basis_bps,
        jump_bps: jump.map(|j| j as u32),
    }
}

/// Disagreement between rates, in bps of the lowest; 0 for none or one.
fn spread_of(rates: &[i128]) -> i128 {
    match (rates.iter().copied().min(), rates.iter().copied().max()) {
        (Some(low), Some(high)) => (high - low) * BPS / low,
        _ => 0,
    }
}

fn min_out(env: &Env, amount_in: i128, rate: i128, tolerance_bps: u32) -> i128 {
    if amount_in <= 0 {
        panic_with_error!(env, Error::InvalidAmount);
    }
    let keep = BPS - tolerance_bps as i128;
    match amount_in
        .checked_mul(rate)
        .and_then(|v| v.checked_mul(keep))
    {
        Some(v) => v / (RATE_SCALE * BPS),
        None => panic_with_error!(env, Error::InvalidAmount),
    }
}

fn deviation_bps(env: &Env, amount_in: i128, amount_out: i128, rate: i128) -> i128 {
    if amount_in <= 0 {
        panic_with_error!(env, Error::InvalidAmount);
    }
    let expected = match amount_in.checked_mul(rate) {
        Some(v) => v,
        None => panic_with_error!(env, Error::InvalidAmount),
    };
    match amount_out
        .checked_mul(RATE_SCALE)
        .and_then(|v| v.checked_mul(BPS))
    {
        Some(v) => v / expected - BPS,
        None => panic_with_error!(env, Error::InvalidAmount),
    }
}

#[cfg(test)]
mod test;
