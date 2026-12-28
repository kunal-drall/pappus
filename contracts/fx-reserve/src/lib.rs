#![no_std]
//! # FX Reserve
//!
//! Issues a local-currency coin backed by dollars. Anyone sells the dollar stablecoin
//! to the reserve and receives newly minted coin at the oracle's rate less a spread;
//! anyone sells the coin back and receives dollars at the same rate less the spread,
//! and the coin they sold is burned. A pool's local side is inventory someone had to
//! deposit; the reserve's is minted, so it never runs dry while the backing holds.
//!
//! **The coin's only minter is this contract.** Its issuer hands the coin's Stellar
//! Asset Contract admin to the reserve (`set_admin`) and then gives its own key a
//! weight of zero, so no one, the operator included, can create the coin except by
//! paying dollars in here. The reserve has no other way to mint.
//!
//! **Backing.** Liabilities are the coin outstanding, valued in dollars at the
//! oracle's rate. A mint must leave the dollars held at or above `min_ratio_bps` of
//! liabilities, so the reserve needs an equity buffer before it issues anything, and
//! minting stops when the buffer is spent. The operator may withdraw only dollars
//! above that floor. Redemptions never wait on the floor: while the backing covers
//! liabilities they pay in full, and below that every redemption pays the same share
//! (dollars held over liabilities), so no holder gains by leaving first.
//!
//! **The FX Pool's interface.** `pair`, `quote`, `swap`, `reserves` and `config`
//! behave as the FX Pool's do, with the same errors numbered 1 to 13, the same
//! circuit breakers (a stale oracle, a jump between records), the same weekend
//! spread and the same net-dollar limits per 5 minutes and per UTC day. So the FX
//! Router routes through a reserve as it does through a pool: reais in, dollars,
//! then reserve-issued pesos to a supplier, with one signature. `reserves().local`
//! is what the reserve could still mint, the counterpart of a pool's inventory.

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
/// Largest spread the reserve may charge (5%).
pub const MAX_SPREAD_BPS: u32 = 500;
/// The highest collateral floor the operator may set (500%).
pub const MAX_RATIO_BPS: u32 = 50_000;
/// The short trading-limit window.
pub const WINDOW: u64 = 300;
/// The long trading-limit window.
pub const DAY: u64 = 86_400;
const WEEK_CLOSE: u64 = 5 * DAY + 21 * 3600;
const WEEK_OPEN: u64 = 21 * 3600;

const DAY_LEDGERS: u32 = 17_280;
const INSTANCE_TTL_THRESHOLD: u32 = DAY_LEDGERS * 30;
const INSTANCE_TTL_EXTEND_TO: u32 = DAY_LEDGERS * 90;

// ---------------------------------------------------------------------------
// SEP-40 oracle interface (matches Reflector's contracts and the FX Pool's).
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

/// The reserve's terms, set by the operator.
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
    /// The least backing a mint or a withdrawal may leave, in basis points of
    /// liabilities: 12_000 keeps $1.20 for every dollar of coin outstanding.
    pub min_ratio_bps: u32,
    /// Whether the reserve takes swaps.
    pub active: bool,
}

/// What a swap would give now: the FX Pool's `Quote`, field for field.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Quote {
    /// The oracle's rate: units of the local currency per dollar, 14 decimals.
    pub rate: i128,
    pub rate_at: u64,
    pub spread_bps: u32,
    pub amount_out: i128,
    /// What the spread kept, in the token the trader receives.
    pub fee: i128,
}

/// Net dollars into the reserve (negative: out of it) since a window began.
#[contracttype]
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Flow {
    pub start: u64,
    pub net: i128,
}

/// The FX Pool's `Reserves`: dollars held, the coin the reserve could still mint
/// before the floor or the day's limit stops it, and the two limit windows.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Reserves {
    pub usd: i128,
    pub local: i128,
    pub window: Flow,
    pub day: Flow,
}

/// Proof of reserve, from the contract's own balances and the oracle's latest rate.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Backing {
    /// Dollars the reserve holds.
    pub usd: i128,
    /// Coin outstanding: minted less redeemed.
    pub supply: i128,
    /// That coin in dollars at `rate`, rounded up.
    pub liabilities: i128,
    /// `usd` over `liabilities` in basis points; None while nothing is outstanding.
    pub ratio_bps: Option<i128>,
    /// The floor a mint or withdrawal must respect.
    pub min_ratio_bps: u32,
    /// The oracle's latest rate (units per dollar, 14 decimals) and its time.
    pub rate: i128,
    pub rate_at: u64,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    PendingAdmin,
    Usd,
    Coin,
    Symbol,
    Oracle,
    Config,
    Window,
    Day,
    Supply,
}

/// 1 to 13 match the FX Pool's errors, so a router or client reads them the same way.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// The token sold is neither the dollar stablecoin nor the coin.
    InvalidToken = 1,
    /// The amount is not positive, too large, or too small to give anything.
    InvalidAmount = 2,
    /// The operator has paused the reserve.
    PoolClosed = 3,
    /// The oracle has no price for the currency.
    NoPrice = 4,
    /// The oracle's price is older than `max_age`.
    StalePrice = 5,
    /// The oracle's last two records differ by more than `max_jump_bps`.
    BreakerOpen = 6,
    /// The swap would give less than `min_out`.
    SlippageExceeded = 7,
    /// The reserve holds too few dollars to pay the redemption.
    InsufficientLiquidity = 8,
    /// The swap would take the 5-minute net flow past its limit.
    WindowLimit = 9,
    /// The swap would take the day's net flow past its limit.
    DailyLimit = 10,
    InvalidConfig = 11,
    NoPendingAdmin = 12,
    /// The two tokens must have the same number of decimals.
    DecimalsMismatch = 13,
    /// A mint or withdrawal would leave the backing under `min_ratio_bps`.
    BelowMinRatio = 14,
    /// The reserve isn't the coin's admin yet, so it can't mint.
    NotCoinAdmin = 15,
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

/// After every mint and redemption: what backs the coin now.
#[contractevent(topics = ["backing"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BackingChanged {
    pub usd: i128,
    pub supply: i128,
}

#[contractevent(topics = ["config_set"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ConfigSet {
    pub config: Config,
}

#[contractevent(topics = ["withdrawn"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Withdrawn {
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
pub struct FxReserve;

#[contractimpl]
impl FxReserve {
    /// `usd` is the dollar stablecoin's contract and `coin` the issued coin's Stellar
    /// Asset Contract; `symbol` is the currency's code on the oracle, e.g. MXN. The
    /// coin's admin must then be handed to this contract before it can mint.
    pub fn __constructor(env: Env, admin: Address, usd: Address, coin: Address, symbol: Symbol, oracle: Address, config: Config) {
        if usd == coin {
            panic_with_error!(&env, Error::InvalidToken);
        }
        if token::Client::new(&env, &usd).decimals() != token::Client::new(&env, &coin).decimals() {
            panic_with_error!(&env, Error::DecimalsMismatch);
        }
        validate(&env, &config);
        let s = env.storage().instance();
        s.set(&DataKey::Admin, &admin);
        s.set(&DataKey::Usd, &usd);
        s.set(&DataKey::Coin, &coin);
        s.set(&DataKey::Symbol, &symbol);
        s.set(&DataKey::Oracle, &oracle);
        s.set(&DataKey::Config, &config);
        s.set(&DataKey::Supply, &0i128);
        bump_instance(&env);
    }

    // --- Reads -----------------------------------------------------------------

    pub fn admin(env: Env) -> Address {
        get(&env, &DataKey::Admin)
    }

    /// The dollar stablecoin, the issued coin, and the currency's oracle code.
    pub fn pair(env: Env) -> (Address, Address, Symbol) {
        (get(&env, &DataKey::Usd), get(&env, &DataKey::Coin), get(&env, &DataKey::Symbol))
    }

    pub fn oracle(env: Env) -> Address {
        get(&env, &DataKey::Oracle)
    }

    pub fn config(env: Env) -> Config {
        get(&env, &DataKey::Config)
    }

    /// Coin outstanding: minted less redeemed.
    pub fn supply(env: Env) -> i128 {
        get(&env, &DataKey::Supply)
    }

    /// Dollars held, liabilities at the oracle's latest rate, and their ratio. Reads
    /// the latest rate without the breakers, so it answers while swaps are paused.
    pub fn backing(env: Env) -> Backing {
        let config = Self::config(env.clone());
        let (rate, rate_at) = latest(&env);
        let usd = held(&env);
        let supply = Self::supply(env.clone());
        let liabilities = liabilities_of(&env, supply, rate);
        let ratio_bps = (liabilities > 0).then(|| ratio(&env, usd, liabilities));
        Backing { usd, supply, liabilities, ratio_bps, min_ratio_bps: config.min_ratio_bps, rate, rate_at }
    }

    /// Dollars held, the coin that could still be minted, and the limit windows.
    pub fn reserves(env: Env) -> Reserves {
        let now = env.ledger().timestamp();
        let config = Self::config(env.clone());
        let usd = held(&env);
        let day = current(&env, &DataKey::Day, now, DAY);
        let window = current(&env, &DataKey::Window, now, WINDOW);
        let oracle = PriceOracleClient::new(&env, &get(&env, &DataKey::Oracle));
        let rate = oracle
            .lastprice(&Asset::Other(get(&env, &DataKey::Symbol)))
            .and_then(|p| rate_of(oracle.decimals(), p.price));
        let local = match rate {
            Some(rate) => {
                let liabilities = liabilities_of(&env, Self::supply(env.clone()), rate);
                let dollars = mint_capacity(usd, liabilities, config.min_ratio_bps)
                    .min((config.limit_window - window.net).max(0))
                    .min((config.limit_day - day.net).max(0));
                dollars.checked_mul(rate).map_or(0, |v| v / one())
            }
            None => 0,
        };
        Reserves { usd, local, window, day }
    }

    /// What selling `amount_in` of `sell` gives now. Fails as `swap` would, except
    /// for the trading limits, the floor and the reserve's dollars, which `swap` checks.
    pub fn quote(env: Env, sell: Address, amount_in: i128) -> Quote {
        let config = Self::config(env.clone());
        let (rate, rate_at) = reference(&env, &config);
        let usd_in = sell_usd(&env, &sell);
        let mut q = price(&env, &config, usd_in, amount_in, rate, rate_at);
        if !usd_in {
            q.amount_out = redemption(&env, q.amount_out, rate);
        }
        q
    }

    // --- Swaps -----------------------------------------------------------------

    /// Sells `amount_in` of `sell` for the other token at the oracle's rate less the
    /// spread: dollars mint the coin, the coin is burned for dollars. Returns what the
    /// trader received, and fails if that is less than `min_out`.
    pub fn swap(env: Env, trader: Address, sell: Address, amount_in: i128, min_out: i128) -> i128 {
        trader.require_auth();
        let config = Self::config(env.clone());
        if !config.active {
            panic_with_error!(&env, Error::PoolClosed);
        }
        let usd_in = sell_usd(&env, &sell);
        let (rate, rate_at) = reference(&env, &config);
        let q = price(&env, &config, usd_in, amount_in, rate, rate_at);
        let (usd, coin, _) = Self::pair(env.clone());
        let me = env.current_contract_address();
        let supply = Self::supply(env.clone());
        let now = env.ledger().timestamp();

        let amount_out = if usd_in {
            // Mint: the dollars come in, and the backing must still clear the floor.
            let minter = token::StellarAssetClient::new(&env, &coin);
            if minter.admin() != me {
                panic_with_error!(&env, Error::NotCoinAdmin);
            }
            let out = q.amount_out;
            if out < min_out {
                panic_with_error!(&env, Error::SlippageExceeded);
            }
            track(&env, &DataKey::Window, now, WINDOW, amount_in, config.limit_window, Error::WindowLimit);
            track(&env, &DataKey::Day, now, DAY, amount_in, config.limit_day, Error::DailyLimit);
            let Some(next) = supply.checked_add(out) else {
                panic_with_error!(&env, Error::InvalidAmount);
            };
            let Some(after) = held(&env).checked_add(amount_in) else {
                panic_with_error!(&env, Error::InvalidAmount);
            };
            require_floor(&env, after, liabilities_of(&env, next, rate), config.min_ratio_bps);
            token::Client::new(&env, &usd).transfer(&trader, &me, &amount_in);
            minter.mint(&trader, &out);
            env.storage().instance().set(&DataKey::Supply, &next);
            out
        } else {
            // Redeem: the coin comes in and is burned; the dollars go out, pro rata below full backing.
            let out = redemption(&env, q.amount_out, rate);
            if out < min_out {
                panic_with_error!(&env, Error::SlippageExceeded);
            }
            if out <= 0 {
                panic_with_error!(&env, Error::InvalidAmount);
            }
            track(&env, &DataKey::Window, now, WINDOW, -out, config.limit_window, Error::WindowLimit);
            track(&env, &DataKey::Day, now, DAY, -out, config.limit_day, Error::DailyLimit);
            let dollars = token::Client::new(&env, &usd);
            if dollars.balance(&me) < out {
                panic_with_error!(&env, Error::InsufficientLiquidity);
            }
            let coins = token::Client::new(&env, &coin);
            coins.transfer(&trader, &me, &amount_in);
            coins.burn(&me, &amount_in);
            dollars.transfer(&me, &trader, &out);
            // Coin burned by its holders elsewhere still counts here: liabilities never read low.
            env.storage().instance().set(&DataKey::Supply, &(supply - amount_in).max(0));
            out
        };

        Swapped { trader, sold: sell, amount_in, amount_out, rate, fee: q.fee }.publish(&env);
        BackingChanged { usd: held(&env), supply: Self::supply(env.clone()) }.publish(&env);
        bump_instance(&env);
        amount_out
    }

    // --- Operator --------------------------------------------------------------

    pub fn set_config(env: Env, config: Config) {
        require_admin(&env);
        validate(&env, &config);
        env.storage().instance().set(&DataKey::Config, &config);
        ConfigSet { config }.publish(&env);
        bump_instance(&env);
    }

    /// Takes dollars above the floor out of the reserve: the operator's buffer, never
    /// the holders' backing. Needs a fresh, steady oracle rate while coin is outstanding.
    pub fn withdraw(env: Env, amount: i128, to: Address) {
        require_admin(&env);
        if amount <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        let config = Self::config(env.clone());
        let supply = Self::supply(env.clone());
        let left = held(&env) - amount;
        if left < 0 {
            panic_with_error!(&env, Error::InsufficientLiquidity);
        }
        if supply > 0 {
            let (rate, _) = reference(&env, &config);
            require_floor(&env, left, liabilities_of(&env, supply, rate), config.min_ratio_bps);
        }
        let (usd, _, _) = Self::pair(env.clone());
        token::Client::new(&env, &usd).transfer(&env.current_contract_address(), &to, &amount);
        Withdrawn { amount, to }.publish(&env);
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
// Pricing (as the FX Pool prices).
// ---------------------------------------------------------------------------

fn one() -> i128 {
    10i128.pow(RATE_DECIMALS)
}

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
    let into_week = ((t / DAY + 4) % 7) * DAY + t % DAY;
    !(WEEK_OPEN..WEEK_CLOSE).contains(&into_week)
}

/// What selling `amount_in` gives at `rate` with `spread_bps` kept, rounded toward
/// the reserve: (amount out, fee). None if the arithmetic overflows.
pub fn fill(usd_in: bool, amount_in: i128, rate: i128, spread_bps: u32) -> Option<(i128, i128)> {
    let gross = if usd_in {
        amount_in.checked_mul(rate)? / one()
    } else {
        amount_in.checked_mul(one())? / rate
    };
    let kept = gross.checked_mul(spread_bps as i128)?;
    let fee = (kept + BPS - 1) / BPS;
    Some((gross - fee, fee))
}

/// Coin outstanding in dollars at `rate`, rounded up so the backing never reads high.
pub fn liabilities(supply: i128, rate: i128) -> Option<i128> {
    if supply <= 0 {
        return Some(0);
    }
    Some((supply.checked_mul(one())? + rate - 1) / rate)
}

/// Dollars that could still come in for newly minted coin before the backing of
/// `usd` against `liabilities` falls to `min_ratio_bps`, ignoring the spread (which
/// only adds backing). Unbounded at a floor of 100%, which minting can never break.
pub fn mint_capacity(usd: i128, liabilities: i128, min_ratio_bps: u32) -> i128 {
    let floor = min_ratio_bps as i128;
    if floor <= BPS {
        return i128::MAX;
    }
    // (usd + x) * BPS >= floor * (liabilities + x)  =>  x <= (usd * BPS - floor * liabilities) / (floor - BPS)
    match (usd.checked_mul(BPS), floor.checked_mul(liabilities)) {
        (Some(have), Some(need)) if have > need => (have - need) / (floor - BPS),
        _ => 0,
    }
}

/// What a redemption that would pay `out` in full pays now: all of it while the
/// backing covers liabilities, the backing's share of it below that.
pub fn pro_rata(out: i128, usd: i128, liabilities: i128) -> Option<i128> {
    if liabilities <= 0 || usd >= liabilities {
        return Some(out);
    }
    Some(out.checked_mul(usd.max(0))? / liabilities)
}

fn redemption(env: &Env, out: i128, rate: i128) -> i128 {
    let supply: i128 = get(env, &DataKey::Supply);
    let liabilities = liabilities_of(env, supply, rate);
    pro_rata(out, held(env), liabilities).unwrap_or_else(|| panic_with_error!(env, Error::InvalidAmount))
}

fn liabilities_of(env: &Env, supply: i128, rate: i128) -> i128 {
    liabilities(supply, rate).unwrap_or_else(|| panic_with_error!(env, Error::InvalidAmount))
}

fn ratio(env: &Env, usd: i128, liabilities: i128) -> i128 {
    usd.checked_mul(BPS).map(|v| v / liabilities).unwrap_or_else(|| panic_with_error!(env, Error::InvalidAmount))
}

fn require_floor(env: &Env, usd: i128, liabilities: i128, min_ratio_bps: u32) {
    if liabilities == 0 {
        return;
    }
    match (usd.checked_mul(BPS), liabilities.checked_mul(min_ratio_bps as i128)) {
        (Some(have), Some(need)) if have >= need => {}
        _ => panic_with_error!(env, Error::BelowMinRatio),
    }
}

fn held(env: &Env) -> i128 {
    let usd: Address = get(env, &DataKey::Usd);
    token::Client::new(env, &usd).balance(&env.current_contract_address())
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

/// The oracle's latest rate, without the breakers: for reads.
fn latest(env: &Env) -> (i128, u64) {
    let oracle = PriceOracleClient::new(env, &get(env, &DataKey::Oracle));
    let Some(last) = oracle.lastprice(&Asset::Other(get(env, &DataKey::Symbol))) else {
        panic_with_error!(env, Error::NoPrice);
    };
    let Some(rate) = rate_of(oracle.decimals(), last.price) else {
        panic_with_error!(env, Error::NoPrice);
    };
    (rate, last.timestamp)
}

/// The oracle's latest rate, once it passes both circuit breakers.
fn reference(env: &Env, config: &Config) -> (i128, u64) {
    let oracle = PriceOracleClient::new(env, &get(env, &DataKey::Oracle));
    let asset = Asset::Other(get(env, &DataKey::Symbol));
    let decimals = oracle.decimals();
    let (rate, at) = latest(env);
    if env.ledger().timestamp().saturating_sub(at) > config.max_age {
        panic_with_error!(env, Error::StalePrice);
    }
    let before = at.checked_sub(oracle.resolution() as u64);
    let previous = before.and_then(|t| oracle.price(&asset, &t)).and_then(|p| rate_of(decimals, p.price));
    let Some(previous) = previous else {
        panic_with_error!(env, Error::BreakerOpen);
    };
    let jump = (rate - previous).abs().checked_mul(BPS);
    let allowed = previous.checked_mul(config.max_jump_bps as i128);
    match (jump, allowed) {
        (Some(jump), Some(allowed)) if jump <= allowed => (rate, at),
        _ => panic_with_error!(env, Error::BreakerOpen),
    }
}

fn sell_usd(env: &Env, sell: &Address) -> bool {
    let usd: Address = get(env, &DataKey::Usd);
    let coin: Address = get(env, &DataKey::Coin);
    if *sell == usd {
        true
    } else if *sell == coin {
        false
    } else {
        panic_with_error!(env, Error::InvalidToken)
    }
}

// ---------------------------------------------------------------------------
// Trading limits (as the FX Pool's).
// ---------------------------------------------------------------------------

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
        && c.limit_day >= c.limit_window
        && c.min_ratio_bps as i128 >= BPS
        && c.min_ratio_bps <= MAX_RATIO_BPS;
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
