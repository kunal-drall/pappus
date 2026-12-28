#![no_std]
//! # FX Pool
//!
//! Swaps between a US dollar stablecoin and a local-currency stablecoin at the
//! oracle's reference rate: a fixed-price market maker. A business in Buenos Aires
//! that holds pesos on Stellar and owes a supplier dollars swaps here at the
//! published rate plus a known spread, however thin the order book is that day.
//!
//! **Price.** Rates are units of the local currency per US dollar with 14 decimals,
//! from a SEP-40 oracle (Reflector's FX feed). A swap fills at that rate with
//! `spread_bps` taken from what the trader receives, rounded toward the pool:
//!
//! ```text
//! dollars in:  out = in * rate / 10^14,  less the spread
//! dollars out: out = in * 10^14 / rate,  less the spread
//! ```
//!
//! The trader names the least it accepts (`min_out`), as `destMin` does for a path
//! payment, so a price update between the quote and the signature can't surprise it.
//!
//! **Circuit breakers.** Swaps stop when the oracle's latest price is older than
//! `max_age`, or when it differs from the oracle's previous record by more than
//! `max_jump_bps` (or that record is missing). Both clear on their own once the
//! oracle publishes a price in line with the last one.
//!
//! **Trading limits.** The net dollars that flow in or out are capped per 5-minute
//! window and per UTC day, so a bad price or a drained reserve costs at most a
//! window's worth before the operator can act.
//!
//! **Weekends.** FX markets shut from Friday 21:00 to Sunday 21:00 UTC and the
//! oracle's rate goes quiet. Rather than close, the pool widens its spread to
//! `weekend_spread_bps` for those hours.
//!
//! **Reserves** are the contract's own token balances: anyone can add inventory by
//! sending tokens to it, and the spread stays in the pool. The operator (the admin)
//! sets the terms and withdraws inventory; it can't move a trader's tokens or change
//! the oracle or tokens, which are fixed when the contract is created. A new
//! operator must accept the role (`propose_admin`, `accept_admin`).

use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, token, Address, Env, Symbol,
};

#[cfg(test)]
mod test;

/// Basis points in 100%.
pub const BPS: i128 = 10_000;
/// Decimals of every rate this contract returns.
pub const RATE_DECIMALS: u32 = 14;
/// Largest spread the pool may charge (5%).
pub const MAX_SPREAD_BPS: u32 = 500;
/// The short trading-limit window.
pub const WINDOW: u64 = 300;
/// The long trading-limit window.
pub const DAY: u64 = 86_400;
/// When the FX week closes and reopens, in seconds after Sunday 00:00 UTC.
const WEEK_CLOSE: u64 = 5 * DAY + 21 * 3600;
const WEEK_OPEN: u64 = 21 * 3600;

const DAY_LEDGERS: u32 = 17_280;
const INSTANCE_TTL_THRESHOLD: u32 = DAY_LEDGERS * 30;
const INSTANCE_TTL_EXTEND_TO: u32 = DAY_LEDGERS * 90;

// ---------------------------------------------------------------------------
// SEP-40 oracle interface (matches Reflector's contracts).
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

/// The pool's terms, set by the operator.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    /// Taken from what the trader receives, each way.
    pub spread_bps: u32,
    /// The spread from Friday 21:00 to Sunday 21:00 UTC, when FX markets are shut.
    pub weekend_spread_bps: u32,
    /// The oldest oracle price a swap may use, in seconds.
    pub max_age: u64,
    /// The largest move between the oracle's last two records before swaps stop.
    pub max_jump_bps: u32,
    /// Net dollars (in the stablecoin's units) that may flow in or out per 5 minutes.
    pub limit_window: i128,
    /// Net dollars that may flow in or out per UTC day.
    pub limit_day: i128,
    /// Whether the pool takes swaps.
    pub active: bool,
}

/// What a swap would give now.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Quote {
    /// The oracle's rate: units of the local currency per dollar, 14 decimals.
    pub rate: i128,
    /// When the oracle published it.
    pub rate_at: u64,
    /// The spread applied, in basis points.
    pub spread_bps: u32,
    /// What the trader receives.
    pub amount_out: i128,
    /// What the spread kept, in the token the trader receives.
    pub fee: i128,
}

/// Net dollars into the pool (negative: out of it) since a window began.
#[contracttype]
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Flow {
    pub start: u64,
    pub net: i128,
}

/// The pool's state for a reader: reserves and what the limits still allow.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Reserves {
    pub usd: i128,
    pub local: i128,
    pub window: Flow,
    pub day: Flow,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    PendingAdmin,
    Usd,
    Local,
    Symbol,
    Oracle,
    Config,
    Window,
    Day,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// The token sold is neither of the pool's two.
    InvalidToken = 1,
    /// The amount is not positive, too large, or too small to give anything.
    InvalidAmount = 2,
    /// The operator has paused the pool.
    PoolClosed = 3,
    /// The oracle has no price for the currency.
    NoPrice = 4,
    /// The oracle's price is older than `max_age`.
    StalePrice = 5,
    /// The oracle's last two records differ by more than `max_jump_bps`.
    BreakerOpen = 6,
    /// The swap would give less than `min_out`.
    SlippageExceeded = 7,
    /// The pool holds too little of the token bought.
    InsufficientLiquidity = 8,
    /// The swap would take the 5-minute net flow past its limit.
    WindowLimit = 9,
    /// The swap would take the day's net flow past its limit.
    DailyLimit = 10,
    InvalidConfig = 11,
    NoPendingAdmin = 12,
    /// The two tokens must have the same number of decimals.
    DecimalsMismatch = 13,
}

#[contractevent(topics = ["swapped"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Swapped {
    #[topic]
    pub trader: Address,
    pub sold: Address,
    pub amount_in: i128,
    pub amount_out: i128,
    pub rate: i128,
    pub fee: i128,
}

#[contractevent(topics = ["config_set"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ConfigSet {
    pub config: Config,
}

#[contractevent(topics = ["withdrawn"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Withdrawn {
    pub token: Address,
    pub amount: i128,
    pub to: Address,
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
pub struct FxPool;

#[contractimpl]
impl FxPool {
    /// `symbol` is the currency's code on the oracle, e.g. ARS; `usd` and `local` are
    /// the two tokens' contracts.
    pub fn __constructor(env: Env, admin: Address, usd: Address, local: Address, symbol: Symbol, oracle: Address, config: Config) {
        if usd == local {
            panic_with_error!(&env, Error::InvalidToken);
        }
        if token::Client::new(&env, &usd).decimals() != token::Client::new(&env, &local).decimals() {
            panic_with_error!(&env, Error::DecimalsMismatch);
        }
        validate(&env, &config);
        let s = env.storage().instance();
        s.set(&DataKey::Admin, &admin);
        s.set(&DataKey::Usd, &usd);
        s.set(&DataKey::Local, &local);
        s.set(&DataKey::Symbol, &symbol);
        s.set(&DataKey::Oracle, &oracle);
        s.set(&DataKey::Config, &config);
        bump_instance(&env);
    }

    // --- Reads -----------------------------------------------------------------

    pub fn admin(env: Env) -> Address {
        get(&env, &DataKey::Admin)
    }

    /// The dollar stablecoin, the local-currency token, and the currency's oracle code.
    pub fn pair(env: Env) -> (Address, Address, Symbol) {
        (get(&env, &DataKey::Usd), get(&env, &DataKey::Local), get(&env, &DataKey::Symbol))
    }

    pub fn oracle(env: Env) -> Address {
        get(&env, &DataKey::Oracle)
    }

    pub fn config(env: Env) -> Config {
        get(&env, &DataKey::Config)
    }

    /// Reserves, and the net flow of the current 5-minute window and day.
    pub fn reserves(env: Env) -> Reserves {
        let now = env.ledger().timestamp();
        let (usd, local, _) = Self::pair(env.clone());
        Reserves {
            usd: token::Client::new(&env, &usd).balance(&env.current_contract_address()),
            local: token::Client::new(&env, &local).balance(&env.current_contract_address()),
            window: current(&env, &DataKey::Window, now, WINDOW),
            day: current(&env, &DataKey::Day, now, DAY),
        }
    }

    /// What selling `amount_in` of `sell` gives now. Fails as `swap` would, except
    /// for the trading limits and the pool's inventory, which `swap` checks.
    pub fn quote(env: Env, sell: Address, amount_in: i128) -> Quote {
        let config = Self::config(env.clone());
        let (rate, rate_at) = reference(&env, &config);
        price(&env, &config, sell_usd(&env, &sell), amount_in, rate, rate_at)
    }

    // --- Swaps -----------------------------------------------------------------

    /// Sells `amount_in` of `sell` (either token) for the other, at the oracle's rate
    /// less the spread, and returns what the trader received. Fails if that is less
    /// than `min_out`.
    pub fn swap(env: Env, trader: Address, sell: Address, amount_in: i128, min_out: i128) -> i128 {
        trader.require_auth();
        let config = Self::config(env.clone());
        if !config.active {
            panic_with_error!(&env, Error::PoolClosed);
        }
        let usd_in = sell_usd(&env, &sell);
        let (rate, rate_at) = reference(&env, &config);
        let q = price(&env, &config, usd_in, amount_in, rate, rate_at);
        if q.amount_out < min_out {
            panic_with_error!(&env, Error::SlippageExceeded);
        }

        // Net dollars into the pool: what comes in when dollars are sold, what goes out when bought.
        let dollars = if usd_in { amount_in } else { -q.amount_out };
        let now = env.ledger().timestamp();
        track(&env, &DataKey::Window, now, WINDOW, dollars, config.limit_window, Error::WindowLimit);
        track(&env, &DataKey::Day, now, DAY, dollars, config.limit_day, Error::DailyLimit);

        let (usd, local, _) = Self::pair(env.clone());
        let buy = if usd_in { local } else { usd };
        let pool = env.current_contract_address();
        let bought = token::Client::new(&env, &buy);
        if bought.balance(&pool) < q.amount_out {
            panic_with_error!(&env, Error::InsufficientLiquidity);
        }
        token::Client::new(&env, &sell).transfer(&trader, &pool, &amount_in);
        bought.transfer(&pool, &trader, &q.amount_out);

        Swapped { trader, sold: sell, amount_in, amount_out: q.amount_out, rate, fee: q.fee }.publish(&env);
        bump_instance(&env);
        q.amount_out
    }

    // --- Operator --------------------------------------------------------------

    pub fn set_config(env: Env, config: Config) {
        require_admin(&env);
        validate(&env, &config);
        env.storage().instance().set(&DataKey::Config, &config);
        ConfigSet { config }.publish(&env);
        bump_instance(&env);
    }

    /// Takes inventory out of the pool. Swaps in flight are atomic, so there is
    /// nothing to reserve: the pool owes no one anything between calls.
    pub fn withdraw(env: Env, token: Address, amount: i128, to: Address) {
        require_admin(&env);
        let (usd, local, _) = Self::pair(env.clone());
        if token != usd && token != local {
            panic_with_error!(&env, Error::InvalidToken);
        }
        if amount <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        token::Client::new(&env, &token).transfer(&env.current_contract_address(), &to, &amount);
        Withdrawn { token, amount, to }.publish(&env);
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
// Pricing.
// ---------------------------------------------------------------------------

/// Units of the currency per dollar (14 decimals) from the oracle's price of one
/// unit in dollars with `decimals` decimals. None for a price that gives no rate.
pub fn rate_of(decimals: u32, price: i128) -> Option<i128> {
    if price <= 0 || decimals > 24 {
        return None;
    }
    let rate = 10i128.pow(decimals + RATE_DECIMALS) / price;
    (rate > 0).then_some(rate)
}

/// Whether `t` falls between Friday 21:00 and Sunday 21:00 UTC.
pub fn is_weekend(t: u64) -> bool {
    // 1970-01-01 was a Thursday: day 4 of a week starting on Sunday.
    let into_week = ((t / DAY + 4) % 7) * DAY + t % DAY;
    !(WEEK_OPEN..WEEK_CLOSE).contains(&into_week)
}

/// What selling `amount_in` gives at `rate` with `spread_bps` kept, rounded toward
/// the pool: (amount out, fee). None if the arithmetic overflows.
pub fn fill(usd_in: bool, amount_in: i128, rate: i128, spread_bps: u32) -> Option<(i128, i128)> {
    let one = 10i128.pow(RATE_DECIMALS);
    let gross = if usd_in {
        amount_in.checked_mul(rate)? / one
    } else {
        amount_in.checked_mul(one)? / rate
    };
    // The fee rounds up, so the trader's side rounds down.
    let kept = gross.checked_mul(spread_bps as i128)?;
    let fee = (kept + BPS - 1) / BPS;
    Some((gross - fee, fee))
}

fn price(env: &Env, config: &Config, usd_in: bool, amount_in: i128, rate: i128, rate_at: u64) -> Quote {
    if amount_in <= 0 {
        panic_with_error!(env, Error::InvalidAmount);
    }
    let spread_bps = if is_weekend(env.ledger().timestamp()) { config.weekend_spread_bps } else { config.spread_bps };
    let Some((amount_out, fee)) = fill(usd_in, amount_in, rate, spread_bps) else {
        panic_with_error!(env, Error::InvalidAmount);
    };
    if amount_out <= 0 {
        panic_with_error!(env, Error::InvalidAmount);
    }
    Quote { rate, rate_at, spread_bps, amount_out, fee }
}

/// The oracle's latest rate, once it passes both circuit breakers.
fn reference(env: &Env, config: &Config) -> (i128, u64) {
    let oracle = PriceOracleClient::new(env, &get(env, &DataKey::Oracle));
    let asset = Asset::Other(get(env, &DataKey::Symbol));
    let decimals = oracle.decimals();
    let Some(last) = oracle.lastprice(&asset) else {
        panic_with_error!(env, Error::NoPrice);
    };
    let Some(rate) = rate_of(decimals, last.price) else {
        panic_with_error!(env, Error::NoPrice);
    };
    if env.ledger().timestamp().saturating_sub(last.timestamp) > config.max_age {
        panic_with_error!(env, Error::StalePrice);
    }
    let before = last.timestamp.checked_sub(oracle.resolution() as u64);
    let previous = before.and_then(|t| oracle.price(&asset, &t)).and_then(|p| rate_of(decimals, p.price));
    let Some(previous) = previous else {
        panic_with_error!(env, Error::BreakerOpen);
    };
    // |rate - previous| / previous > max_jump, without dividing.
    let jump = (rate - previous).abs().checked_mul(BPS);
    let allowed = previous.checked_mul(config.max_jump_bps as i128);
    match (jump, allowed) {
        (Some(jump), Some(allowed)) if jump <= allowed => (rate, last.timestamp),
        _ => panic_with_error!(env, Error::BreakerOpen),
    }
}

fn sell_usd(env: &Env, sell: &Address) -> bool {
    let usd: Address = get(env, &DataKey::Usd);
    let local: Address = get(env, &DataKey::Local);
    if *sell == usd {
        true
    } else if *sell == local {
        false
    } else {
        panic_with_error!(env, Error::InvalidToken)
    }
}

// ---------------------------------------------------------------------------
// Trading limits.
// ---------------------------------------------------------------------------

/// The flow of the window that contains `now` (empty if the stored one has ended).
fn current(env: &Env, key: &DataKey, now: u64, length: u64) -> Flow {
    let start = now - now % length;
    match env.storage().instance().get::<_, Flow>(key) {
        Some(flow) if flow.start == start => flow,
        _ => Flow { start, net: 0 },
    }
}

fn track(env: &Env, key: &DataKey, now: u64, length: u64, dollars: i128, limit: i128, error: Error) {
    let mut flow = current(env, key, now, length);
    match flow.net.checked_add(dollars).and_then(|net| net.checked_abs().map(|abs| (net, abs))) {
        Some((net, abs)) if abs <= limit => flow.net = net,
        _ => panic_with_error!(env, error),
    }
    env.storage().instance().set(key, &flow);
}

// ---------------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------------

fn validate(env: &Env, c: &Config) {
    let ok = c.spread_bps <= MAX_SPREAD_BPS
        && c.weekend_spread_bps >= c.spread_bps
        && c.weekend_spread_bps <= MAX_SPREAD_BPS
        && c.max_age > 0
        && c.max_age <= 3_600
        && c.max_jump_bps > 0
        && c.max_jump_bps <= 5_000
        && c.limit_window > 0
        && c.limit_day >= c.limit_window;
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
