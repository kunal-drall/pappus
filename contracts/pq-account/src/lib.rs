#![no_std]
//! # Pappus Account (v4)
//!
//! A Stellar smart account controlled by a post-quantum key, with scoped
//! spending keys for AI agents and servers.
//!
//! * **Owner** — an ML-DSA-44 (FIPS 204) public key. The matching secret key
//!   is generated and kept on the user's device; nobody else can produce an
//!   owner signature. The owner can authorize anything, including adding and
//!   removing agents and rotating the owner key. Verification uses the
//!   `ml_dsa_44_verify` host function added in Protocol 30 (CAP-87).
//!   Rotating the owner takes a proof that the new key works (see
//!   [`PappusAccount::rotate_owner`]), so a mistyped key can't lock the
//!   account.
//! * **Agents** — Ed25519 keys the owner hands to software (an AI agent, a
//!   payroll job, a backend). Each agent holds a grant ([`AgentPolicy`]):
//!   - only SEP-41 `transfer` of the account's own funds (`from` must be this
//!     account), on the tokens it was granted;
//!   - per token, at most `limit` per spending window and at most
//!     `max_per_tx` per payment;
//!   - windows are `period` seconds long and anchored to the moment the grant
//!     was made, not to UTC midnight;
//!   - optionally, only to the listed `recipients`;
//!   - until `expires_at`, and only while the account's epoch is the one the
//!     grant was made in (see `revoke_all`).
//!
//!   - and, once the owner has named a router and its pools ([`PappusAccount::set_swaps`]),
//!     a `swap` through that router: the coin sold counts against the agent's
//!     limit for it exactly as a payment would, and what's bought goes to this
//!     account or to one of the agent's recipients. Only the owner's pools may
//!     be named, so a swap can't route the funds through a contract of the
//!     agent's choosing.
//!
//!   The one other thing an agent may authorize is `remove_agent` of its own
//!   key, so a finished or compromised agent can retire itself. If an agent is
//!   prompt-injected or its server is breached, the loss is capped at what is
//!   left of its window.
//!
//! Replay protection comes from Soroban's authorization framework: every
//! signature payload commits to the network, a nonce and an expiration ledger.
//! Transaction fees are paid by whoever submits the transaction; a fee payer
//! cannot move the account's funds.
//!
//! Each authorization keeps the account's instance and code from being
//! archived for about 90 days, so an account in use never needs restoring.

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractevent, contractimpl, contracttype,
    crypto::Hash,
    panic_with_error, symbol_short,
    xdr::ToXdr,
    Address, Bytes, BytesN, Env, Map, MuxedAddress, Symbol, TryFromVal, Vec,
};

/// Contract version, readable with `version()`.
pub const VERSION: u32 = 4;
/// One day, in seconds: the usual spending window.
pub const DAY: u64 = 86_400;
/// Shortest and longest spending window an agent can be given.
pub const MIN_PERIOD: u64 = 60;
pub const MAX_PERIOD: u64 = 366 * DAY;
/// Upper bound on tokens per agent, to keep `__check_auth` cheap.
pub const MAX_AGENT_TOKENS: u32 = 8;
/// Upper bound on an agent's recipient allowlist, to keep `__check_auth` cheap.
pub const MAX_RECIPIENTS: u32 = 8;
/// Upper bound on the pools agents may swap through, to keep `__check_auth` cheap.
pub const MAX_SWAP_POOLS: u32 = 8;

const AGENT_TTL_THRESHOLD: u32 = 17_280 * 30; // ~30 days of ledgers
const AGENT_TTL_EXTEND_TO: u32 = 17_280 * 90; // ~90 days of ledgers
const INSTANCE_TTL_THRESHOLD: u32 = 17_280 * 30;
const INSTANCE_TTL_EXTEND_TO: u32 = 17_280 * 90;
/// ML-DSA context string of the proof `rotate_owner` takes.
pub const ROTATE_CONTEXT: &[u8] = b"pappus:rotate_owner";

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    UnknownAgent = 1,
    AgentExpired = 2,
    /// An agent tried to authorize something other than a token transfer or
    /// the removal of its own key.
    NotAllowed = 3,
    /// An agent tried to move a token it was not granted.
    TokenNotAllowed = 4,
    /// The payment would take the agent over its limit for the current window.
    LimitExceeded = 5,
    InvalidAmount = 6,
    InvalidAgent = 7,
    /// The grant was made before the last `revoke_all` (or owner rotation).
    AgentRevoked = 8,
    /// The agent has a recipient allowlist and the payee is not on it.
    RecipientNotAllowed = 9,
    /// The single payment is larger than the agent's `max_per_tx`.
    PerTxLimitExceeded = 10,
    /// The transfer moves another account's funds (`from` is not this account).
    NotOwnFunds = 11,
    /// A swap names a pool the owner hasn't allowed, or the owner hasn't set a router.
    PoolNotAllowed = 12,
    /// set_swaps was given more than MAX_SWAP_POOLS pools, or a router among them.
    InvalidSwaps = 13,
}

/// What a caller attaches to an authorization for this account.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Signature {
    /// ML-DSA-44 signature (2420 bytes) by the owner over the payload.
    Owner(BytesN<2420>),
    /// Ed25519 signature by a registered agent over the payload.
    Agent(AgentSignature),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentSignature {
    pub public_key: BytesN<32>,
    pub signature: BytesN<64>,
}

/// An agent's allowance for one token, in the token's own units.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TokenLimit {
    /// Most the agent may move per window. Positive.
    pub limit: i128,
    /// Most the agent may move in one payment. 0 means no per-payment cap;
    /// otherwise 1..=limit.
    pub max_per_tx: i128,
}

/// What the owner grants an agent.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentPolicy {
    /// 1..=MAX_AGENT_TOKENS token contracts and their allowances.
    pub limits: Map<Address, TokenLimit>,
    /// Window length in seconds, MIN_PERIOD..=MAX_PERIOD. Windows start when
    /// the grant is made: window n covers [start + n*period, start + (n+1)*period).
    pub period: u64,
    /// Payees the agent may pay, at most MAX_RECIPIENTS. Empty means anyone.
    pub recipients: Vec<Address>,
    /// Ledger time (unix seconds) at which the grant stops working.
    pub expires_at: u64,
}

/// A grant as stored: the policy plus when, and in which epoch, it was made.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentGrant {
    pub policy: AgentPolicy,
    /// Ledger time of `add_agent`; spending windows are anchored here.
    pub start: u64,
    /// The account's epoch when the grant was made. A grant only works while
    /// this equals the current epoch.
    pub epoch: u32,
}

/// Everything a dashboard needs about one agent, in one read.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentStatus {
    pub grant: AgentGrant,
    /// The account's current epoch.
    pub epoch: u32,
    /// Ledger time of this read.
    pub now: u64,
    pub window_start: u64,
    pub window_end: u64,
    /// Spent in the current window, per granted token.
    pub spent: Map<Address, i128>,
}

/// The router and pools agents may swap through, as the owner set them.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SwapRoute {
    pub router: Address,
    pub pools: Vec<Address>,
}

/// How much an agent has moved of one token, and in which window.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct Window {
    index: u64,
    spent: i128,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Owner,
    Epoch,
    Agent(BytesN<32>),
    Spent(BytesN<32>, Address),
    Swaps,
}

/// The owner set (or, with no pools, cleared) what agents may swap through.
#[contractevent(topics = ["swaps_set"])]
pub struct SwapsSet {
    pub router: Address,
    pub pools: u32,
}

#[contractevent(topics = ["agent_added"], data_format = "single-value")]
pub struct AgentAdded {
    #[topic]
    pub agent: BytesN<32>,
    pub expires_at: u64,
}

#[contractevent(topics = ["agent_removed"], data_format = "single-value")]
pub struct AgentRemoved {
    #[topic]
    pub agent: BytesN<32>,
    pub removed: bool,
}

#[contractevent(topics = ["owner_rotated"], data_format = "single-value")]
pub struct OwnerRotated {
    pub ledger: u32,
}

/// Every agent granted before this epoch stopped working.
#[contractevent(topics = ["agents_revoked"], data_format = "single-value")]
pub struct AgentsRevoked {
    pub epoch: u32,
}

/// An agent authorized a payment. `window_total` includes this one.
#[contractevent(topics = ["agent_spent"])]
pub struct AgentSpent {
    #[topic]
    pub agent: BytesN<32>,
    #[topic]
    pub token: Address,
    pub to: Address,
    pub amount: i128,
    pub window_total: i128,
}

#[contract]
pub struct PappusAccount;

#[contractimpl]
impl PappusAccount {
    pub fn __constructor(env: Env, owner: BytesN<1312>) {
        env.storage().instance().set(&DataKey::Owner, &owner);
        extend_instance(&env);
    }

    pub fn version() -> u32 {
        VERSION
    }

    /// The owner's ML-DSA-44 public key.
    pub fn owner(env: Env) -> BytesN<1312> {
        read_owner(&env)
    }

    /// Replace the owner key. Owner only. Also revokes every agent, since the
    /// old key may have been used to add them.
    ///
    /// `proof` is an ML-DSA-44 signature by the new key over this account's
    /// address (its `ScVal` XDR), with [`ROTATE_CONTEXT`] as the context
    /// string. It shows the new key can sign, so a wrong or unusable key can't
    /// lock the owner out for good.
    pub fn rotate_owner(env: Env, new_owner: BytesN<1312>, proof: BytesN<2420>) {
        let me = env.current_contract_address();
        me.require_auth();
        let context = Bytes::from_slice(&env, ROTATE_CONTEXT);
        // Panics (failing the transaction) if the proof is not the new key's.
        env.crypto().ml_dsa_44_verify(&new_owner, &me.to_xdr(&env), &proof, &context);
        env.storage().instance().set(&DataKey::Owner, &new_owner);
        OwnerRotated { ledger: env.ledger().sequence() }.publish(&env);
        bump_epoch(&env);
    }

    /// Kill switch: every agent granted so far stops working at once. Owner only.
    /// Agents added afterwards work as usual.
    pub fn revoke_all(env: Env) {
        env.current_contract_address().require_auth();
        bump_epoch(&env);
    }

    /// The current epoch; grants made in an earlier one are void.
    pub fn epoch(env: Env) -> u32 {
        read_epoch(&env)
    }

    /// Grant (or replace) an agent key. Owner only. Replacing a grant starts
    /// a fresh window.
    pub fn add_agent(env: Env, agent: BytesN<32>, policy: AgentPolicy) {
        env.current_contract_address().require_auth();
        let now = env.ledger().timestamp();
        let count = policy.limits.len();
        let valid = count > 0
            && count <= MAX_AGENT_TOKENS
            && policy.recipients.len() <= MAX_RECIPIENTS
            && policy.period >= MIN_PERIOD
            && policy.period <= MAX_PERIOD
            && policy.expires_at > now
            && !policy.limits.contains_key(env.current_contract_address());
        if !valid {
            panic_with_error!(&env, Error::InvalidAgent);
        }
        for (_, l) in policy.limits.iter() {
            if l.limit <= 0 || l.max_per_tx < 0 || l.max_per_tx > l.limit {
                panic_with_error!(&env, Error::InvalidAgent);
            }
        }
        let key = DataKey::Agent(agent.clone());
        if let Some(old) = env.storage().persistent().get::<_, AgentGrant>(&key) {
            clear_spent(&env, &agent, &old.policy.limits);
        }
        clear_spent(&env, &agent, &policy.limits);
        let expires_at = policy.expires_at;
        let grant = AgentGrant { policy, start: now, epoch: read_epoch(&env) };
        env.storage().persistent().set(&key, &grant);
        env.storage().persistent().extend_ttl(&key, AGENT_TTL_THRESHOLD, AGENT_TTL_EXTEND_TO);
        AgentAdded { agent, expires_at }.publish(&env);
    }

    /// Revoke an agent key. The owner may remove any agent; an agent may
    /// remove only itself. Takes effect from the next ledger.
    pub fn remove_agent(env: Env, agent: BytesN<32>) {
        env.current_contract_address().require_auth();
        let key = DataKey::Agent(agent.clone());
        let old: Option<AgentGrant> = env.storage().persistent().get(&key);
        let removed = old.is_some();
        if let Some(grant) = old {
            clear_spent(&env, &agent, &grant.policy.limits);
            env.storage().persistent().remove(&key);
        }
        AgentRemoved { agent, removed }.publish(&env);
    }

    /// The agent's grant, if any. It may be expired or revoked: compare
    /// `epoch` with `epoch()` and `expires_at` with the ledger time, or use
    /// `agent_status`.
    pub fn agent(env: Env, agent: BytesN<32>) -> Option<AgentGrant> {
        env.storage().persistent().get(&DataKey::Agent(agent))
    }

    /// How much of `token` the agent has moved in the current window.
    pub fn spent(env: Env, agent: BytesN<32>, token: Address) -> i128 {
        let grant: Option<AgentGrant> = env.storage().persistent().get(&DataKey::Agent(agent.clone()));
        match grant {
            Some(g) => window_spent(&env, &agent, &token, window_index(&env, &g)),
            None => 0,
        }
    }

    /// The agent's grant, the current window and what it has spent in it.
    pub fn agent_status(env: Env, agent: BytesN<32>) -> Option<AgentStatus> {
        let grant: AgentGrant = env.storage().persistent().get(&DataKey::Agent(agent.clone()))?;
        let index = window_index(&env, &grant);
        let window_start = grant.start.saturating_add(index.saturating_mul(grant.policy.period));
        let mut spent = Map::new(&env);
        for (token, _) in grant.policy.limits.iter() {
            spent.set(token.clone(), window_spent(&env, &agent, &token, index));
        }
        Some(AgentStatus {
            window_end: window_start.saturating_add(grant.policy.period),
            window_start,
            epoch: read_epoch(&env),
            now: env.ledger().timestamp(),
            spent,
            grant,
        })
    }
}

#[contractimpl]
impl PappusAccount {
    /// Let agents swap through `router`, naming only `pools`. Owner only. An
    /// empty `pools` stops agent swaps. Each swap still counts against the
    /// agent's limit on the coin it sells.
    pub fn set_swaps(env: Env, router: Address, pools: Vec<Address>) {
        let me = env.current_contract_address();
        me.require_auth();
        if pools.len() > MAX_SWAP_POOLS || pools.contains(&router) || router == me {
            panic_with_error!(&env, Error::InvalidSwaps);
        }
        if pools.is_empty() {
            env.storage().instance().remove(&DataKey::Swaps);
        } else {
            env.storage().instance().set(&DataKey::Swaps, &SwapRoute { router: router.clone(), pools: pools.clone() });
        }
        SwapsSet { router, pools: pools.len() }.publish(&env);
    }

    /// The router and pools agents may swap through, if the owner has set them.
    pub fn swaps(env: Env) -> Option<SwapRoute> {
        env.storage().instance().get(&DataKey::Swaps)
    }
}

#[contractimpl]
impl CustomAccountInterface for PappusAccount {
    type Signature = Signature;
    type Error = Error;

    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signature: Signature,
        auth_contexts: Vec<Context>,
    ) -> Result<(), Error> {
        let payload: Bytes = signature_payload.into();
        extend_instance(&env);
        match signature {
            Signature::Owner(sig) => {
                // Panics (failing the transaction) if the signature is invalid.
                env.crypto().ml_dsa_44_verify(&read_owner(&env), &payload, &sig, &Bytes::new(&env));
                Ok(())
            }
            Signature::Agent(agent) => {
                let key = DataKey::Agent(agent.public_key.clone());
                let grant: AgentGrant = env.storage().persistent().get(&key).ok_or(Error::UnknownAgent)?;
                if grant.epoch != read_epoch(&env) {
                    return Err(Error::AgentRevoked);
                }
                if env.ledger().timestamp() >= grant.policy.expires_at {
                    return Err(Error::AgentExpired);
                }
                env.crypto().ed25519_verify(&agent.public_key, &payload, &agent.signature);
                let me = env.current_contract_address();
                let index = window_index(&env, &grant);
                let swaps: Option<SwapRoute> = env.storage().instance().get(&DataKey::Swaps);
                // A swap's router pulls the coin sold from this account in a nested transfer.
                // Each swap allows exactly that one pull, already counted against the limit.
                let mut pulls: Vec<(Address, i128)> = Vec::new(&env);
                for context in auth_contexts.iter() {
                    if let Context::Contract(call) = context {
                        if let Some(route) = swaps.as_ref() {
                            if call.contract == route.router && call.fn_name == symbol_short!("swap") {
                                let (sell, amount) = swap_terms(&env, &me, route, &call.args)?;
                                pulls.push_back((sell, amount));
                            }
                        }
                    }
                }
                let spender = Spender { env: &env, me: &me, agent: &agent.public_key, grant: &grant, index };
                for context in auth_contexts.iter() {
                    let call = match context {
                        Context::Contract(call) => call,
                        _ => return Err(Error::NotAllowed),
                    };
                    // Retiring itself is the only call on the account an agent may sign.
                    if call.contract == me && call.fn_name == Symbol::new(&env, "remove_agent") {
                        let target = call.args.get(0).and_then(|v| BytesN::<32>::try_from_val(&env, &v).ok());
                        if call.args.len() != 1 || target.as_ref() != Some(&agent.public_key) {
                            return Err(Error::NotAllowed);
                        }
                        continue;
                    }
                    if let Some(route) = swaps.as_ref() {
                        if call.contract == route.router && call.fn_name == symbol_short!("swap") {
                            // Checked above; counted here, against the coin sold, paying `to`.
                            let (sell, amount) = swap_terms(&env, &me, route, &call.args)?;
                            let to = arg_address(&env, &call.args, 5).ok_or(Error::RecipientNotAllowed)?;
                            spender.charge(&sell, amount, &to)?;
                            continue;
                        }
                    }
                    if call.fn_name != symbol_short!("transfer") {
                        return Err(Error::NotAllowed);
                    }
                    // SEP-41 transfer(from, to, amount). With delegated signers (CAP-71)
                    // this account can be asked to approve another account's transfer.
                    let from = arg_address(&env, &call.args, 0);
                    if from.as_ref() != Some(&me) {
                        return Err(Error::NotOwnFunds);
                    }
                    let amount = call
                        .args
                        .get(2)
                        .and_then(|v| i128::try_from_val(&env, &v).ok())
                        .ok_or(Error::InvalidAmount)?;
                    // `to` may be muxed (CAP-67); the allowlist is about the underlying account.
                    let to = call
                        .args
                        .get(1)
                        .and_then(|v| MuxedAddress::try_from_val(&env, &v).ok())
                        .map(|m| m.address())
                        .ok_or(Error::RecipientNotAllowed)?;
                    // The router's pull of what a swap sells: allowed once, counted with the swap.
                    if let Some(route) = swaps.as_ref() {
                        if to == route.router {
                            if let Some(i) = pulls.first_index_of((call.contract.clone(), amount)) {
                                pulls.remove(i);
                                continue;
                            }
                        }
                    }
                    spender.charge(&call.contract, amount, &to)?;
                }
                env.storage().persistent().extend_ttl(&key, AGENT_TTL_THRESHOLD, AGENT_TTL_EXTEND_TO);
                Ok(())
            }
        }
    }
}

/// What one agent authorization may spend: checks and records each amount against the grant.
struct Spender<'a> {
    env: &'a Env,
    me: &'a Address,
    agent: &'a BytesN<32>,
    grant: &'a AgentGrant,
    index: u64,
}

impl Spender<'_> {
    /// `amount` of `token` leaving the account for `to`: within the token's
    /// per-payment cap and what is left of the window, to an allowed recipient.
    fn charge(&self, token: &Address, amount: i128, to: &Address) -> Result<(), Error> {
        let env = self.env;
        let allowance = self.grant.policy.limits.get(token.clone()).ok_or(Error::TokenNotAllowed)?;
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if allowance.max_per_tx > 0 && amount > allowance.max_per_tx {
            return Err(Error::PerTxLimitExceeded);
        }
        // What a swap buys may always come back to the account itself.
        if to != self.me && !self.grant.policy.recipients.is_empty() && !self.grant.policy.recipients.contains(to) {
            return Err(Error::RecipientNotAllowed);
        }
        let spent_key = DataKey::Spent(self.agent.clone(), token.clone());
        let spent = window_spent(env, self.agent, token, self.index);
        let total = spent.checked_add(amount).ok_or(Error::LimitExceeded)?;
        if total > allowance.limit {
            return Err(Error::LimitExceeded);
        }
        env.storage().persistent().set(&spent_key, &Window { index: self.index, spent: total });
        env.storage().persistent().extend_ttl(&spent_key, AGENT_TTL_THRESHOLD, AGENT_TTL_EXTEND_TO);
        AgentSpent { agent: self.agent.clone(), token: token.clone(), to: to.clone(), amount, window_total: total }.publish(env);
        Ok(())
    }
}

fn arg_address(env: &Env, args: &Vec<soroban_sdk::Val>, i: u32) -> Option<Address> {
    args.get(i).and_then(|v| Address::try_from_val(env, &v).ok())
}

/// A router `swap(trader, sell, pools, amount_in, min_out, to)` an agent may sign: for this
/// account's own funds, through the owner's pools only. Returns the coin sold and how much.
fn swap_terms(env: &Env, me: &Address, route: &SwapRoute, args: &Vec<soroban_sdk::Val>) -> Result<(Address, i128), Error> {
    if args.len() != 6 {
        return Err(Error::NotAllowed);
    }
    if arg_address(env, args, 0).as_ref() != Some(me) {
        return Err(Error::NotOwnFunds);
    }
    let sell = arg_address(env, args, 1).ok_or(Error::NotAllowed)?;
    let pools = args.get(2).and_then(|v| Vec::<Address>::try_from_val(env, &v).ok()).ok_or(Error::NotAllowed)?;
    if pools.is_empty() {
        return Err(Error::PoolNotAllowed);
    }
    for pool in pools.iter() {
        if !route.pools.contains(&pool) {
            return Err(Error::PoolNotAllowed);
        }
    }
    let amount = args.get(3).and_then(|v| i128::try_from_val(env, &v).ok()).ok_or(Error::InvalidAmount)?;
    Ok((sell, amount))
}

/// Keep the account's instance and code live while it is used.
fn extend_instance(env: &Env) {
    env.storage().instance().extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND_TO);
}

fn read_owner(env: &Env) -> BytesN<1312> {
    env.storage().instance().get(&DataKey::Owner).unwrap()
}

fn read_epoch(env: &Env) -> u32 {
    env.storage().instance().get(&DataKey::Epoch).unwrap_or(0)
}

fn bump_epoch(env: &Env) {
    let epoch = read_epoch(env) + 1;
    env.storage().instance().set(&DataKey::Epoch, &epoch);
    AgentsRevoked { epoch }.publish(env);
}

/// Index of the current window: (now - start) / period.
fn window_index(env: &Env, grant: &AgentGrant) -> u64 {
    env.ledger().timestamp().saturating_sub(grant.start) / grant.policy.period
}

/// Spent in window `index`; a record from an earlier window counts as nothing.
fn window_spent(env: &Env, agent: &BytesN<32>, token: &Address, index: u64) -> i128 {
    let record: Option<Window> = env.storage().persistent().get(&DataKey::Spent(agent.clone(), token.clone()));
    match record {
        Some(w) if w.index == index => w.spent,
        _ => 0,
    }
}

fn clear_spent(env: &Env, agent: &BytesN<32>, limits: &Map<Address, TokenLimit>) {
    for (token, _) in limits.iter() {
        env.storage().persistent().remove(&DataKey::Spent(agent.clone(), token));
    }
}

#[cfg(test)]
mod test;
