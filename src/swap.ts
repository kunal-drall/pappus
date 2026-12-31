// Swaps: the FX Pool contract (contracts/fx-pool), a fixed-price market maker between
// USDC and a local-currency coin at Reflector's FX rate plus a known spread. However
// thin the order book is, a swap fills at the published rate. Between two local
// currencies the FX Router (contracts/fx-router) runs both pools in one transaction:
// the first coin for dollars, the dollars for the second. The router also delivers to
// another account, so a payer can pay a supplier in the supplier's currency.
//
// Best execution against an oracle floor: the pools' price (the oracle's rate less
// their spread) is the least any swap gets. The Stellar order book fills instead when
// it gives more, and when the pools can't (paused, short of inventory, at a trading
// limit), but never below that price: it is the path payment's destMin, so the network
// itself refuses a worse fill. With no fresh, steady oracle rate, nothing swaps.
// Pappus builds the unsigned transaction; the account signs it in its own wallet.
//
// An exact buy (buyAmount instead of amount) prices the other way: what the pools
// charge for exactly that much, from the contract's own fill run backwards, against
// what the order book charges (a strict-receive path payment). The pools' cost is
// then the most the order book may spend, so an invoice is paid in full or not at all.
//
//   GET  /v1/swaps/markets      each pool: the oracle rate, what a dollar buys and costs,
//                               reserves, what the trading limits still allow, and status
//   POST /v1/swaps/quote        { sell, buy, amount | buyAmount, venue? } -> the best fill
//                               right now, and what each venue gives or charges
//   POST /v1/swaps              { ...quote, account, to?, maxSlippagePercent? } -> unsigned XDR
//
// The pool stops itself when the oracle's rate is stale or jumps between records (circuit
// breakers), caps the net dollars in or out per 5 minutes and per day (trading limits),
// and widens its spread while FX markets are shut at the weekend instead of closing.
// Pricing mirrors the contract; test/swap.test.ts checks it against the contract's vectors.
//
// Testnet only: the pools trade simulated coins (pesos, reais) from the Pappus test issuer.

import { Account, Address, Asset, Operation, StrKey, TransactionBuilder, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { fromStroops, toStroops } from './amount.ts';
import { SIMULATED_CORRIDORS, SWAP_ONLY_COINS, TREASURY_COIN, isNetworkName, network, type NetworkConfig, type Stablecoin } from './config.ts';
import { PappusError } from './errors.ts';
import { tokenContract } from './account.ts';
import { balanceOf, loadAccount, stellarDexCosts, stellarDexRoutes, type AccountInfo, type PathAsset } from './horizon.ts';
import { buildGuardedPathPayment, buildGuardedStrictReceive } from './payments.ts';
import { SimulationError, prepareContractCall, simulateRead } from './soroban.ts';

/** Rates are units of the currency per US dollar, with 14 decimals. */
export const RATE_DECIMALS = 14;
const ONE = 10n ** BigInt(RATE_DECIMALS);
const BPS = 10_000n;
const UNIT = 10_000_000n;
const WINDOW_SEC = 300;
const DAY_SEC = 86_400;
const RESOLUTION_SEC = 300;
const CURRENCY_NAMES: Record<string, string> = {
  ...Object.fromEntries([...SIMULATED_CORRIDORS, ...SWAP_ONLY_COINS].map((c) => [c.code, c.currency])),
  pMXN: 'Mexican peso, reserve-issued',
  [TREASURY_COIN.code]: TREASURY_COIN.name,
};

/** A coin a pool trades: a payment coin, or a test coin only the pools trade. */
function poolCoin(net: NetworkConfig, code: string): Stablecoin | undefined {
  return net.stablecoins[code] ?? net.swapCoins[code];
}

/** Its Stellar Asset Contract. */
function coinContract(net: NetworkConfig, code: string): string {
  const coin = poolCoin(net, code);
  return coin ? new Asset(coin.code, coin.issuer).contractId(net.passphrase) : tokenContract(net, code);
}

/** Chain access, replaceable in tests. */
export const chain = {
  read: simulateRead,
  prepare: prepareContractCall,
  account: loadAccount,
  dex: stellarDexRoutes,
  dexCost: stellarDexCosts,
  now: () => Math.floor(Date.now() / 1000),
};

// --- Pricing (mirrors the contract) --------------------------------------------------

/** Units of the currency per dollar from an oracle price of one unit in dollars. Null for no usable rate. */
export function rateOf(price: bigint, decimals = 14): bigint | null {
  if (price <= 0n || decimals > 24) return null;
  const rate = 10n ** BigInt(decimals + RATE_DECIMALS) / price;
  return rate > 0n ? rate : null;
}

/** Whether `t` (unix seconds) falls between Friday 21:00 and Sunday 21:00 UTC. */
export function isWeekend(t: number): boolean {
  const day = Math.floor(t / DAY_SEC);
  const intoWeek = ((day + 4) % 7) * DAY_SEC + (t % DAY_SEC);
  return !(intoWeek >= 21 * 3600 && intoWeek < 5 * DAY_SEC + 21 * 3600);
}

/** What selling `amountIn` gives at `rate` with `spreadBps` kept, rounded toward the pool. */
export function fill(usdIn: boolean, amountIn: bigint, rate: bigint, spreadBps: number): { out: bigint; fee: bigint } {
  const gross = usdIn ? (amountIn * rate) / ONE : (amountIn * ONE) / rate;
  const fee = (gross * BigInt(spreadBps) + BPS - 1n) / BPS;
  return { out: gross - fee, fee };
}

/**
 * The least `amountIn` whose fill gives at least `out`: what buying exactly `out` costs at `rate`
 * with `spreadBps` kept. The fill run backwards, so the pool's own rounding decides it. Null when
 * no amount can.
 */
export function fillIn(usdIn: boolean, out: bigint, rate: bigint, spreadBps: number): bigint | null {
  if (out <= 0n || rate <= 0n || spreadBps < 0 || spreadBps >= 10_000) return null;
  const spread = BigInt(spreadBps);
  // The least gross the spread leaves `out` of: at least out / (1 - spread), then up past the fee's rounding.
  let gross = (out * BPS + (BPS - spread) - 1n) / (BPS - spread);
  while (gross - (gross * spread + BPS - 1n) / BPS < out) gross += 1n;
  // The least amount in whose gross, rounded down as the pool rounds it, reaches that.
  return usdIn ? (gross * ONE + rate - 1n) / rate : (gross * rate + ONE - 1n) / ONE;
}

/** A rate (14 decimals) as a decimal string with trailing zeros trimmed. */
export function formatRate(rate: bigint): string {
  const whole = rate / ONE;
  const frac = (rate % ONE).toString().padStart(RATE_DECIMALS, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

const percent = (bps: number) => (bps / 100).toString();
const iso = (seconds: bigint | number) => new Date(Number(seconds) * 1000).toISOString();
const sym = (s: string) => xdr.ScVal.scvSymbol(s);

// --- Inputs ---------------------------------------------------------------------------

function swapNetwork(value: unknown): NetworkConfig {
  const name = value ?? 'testnet';
  if (!isNetworkName(name)) throw new PappusError('INVALID_NETWORK', 'network must be "testnet" or "mainnet"');
  if (name !== 'testnet') {
    throw new PappusError('TESTNET_ONLY', 'swaps are testnet-only for now: the pools hold simulated coins, and a mainnet pool needs an anchor partner for inventory');
  }
  const net = network(name);
  if (!Object.keys(net.swapPools).length) throw new PappusError('SWAP_UNAVAILABLE', 'no swap pool is deployed on testnet yet', 503);
  return net;
}

/** One pool's part of a swap. */
interface Leg {
  currency: string;
  contract: string;
  coin: Stablecoin;
  /** This leg sells USDC for the currency. */
  usdIn: boolean;
}

interface Pair {
  sell: string;
  buy: string;
  /** One pool against USDC; or, between two currencies, the sold one's pool and then the bought one's. */
  legs: Leg[];
}

function parsePair(net: NetworkConfig, sellValue: unknown, buyValue: unknown): Pair {
  const pools = Object.keys(net.swapPools);
  // Codes are matched without regard to case, then spelled as the network spells them (pMXN).
  const code = (v: unknown) => {
    const given = typeof v === 'string' ? v.trim().toUpperCase() : '';
    return pools.find((p) => p.toUpperCase() === given) ?? given;
  };
  const sell = code(sellValue);
  const buy = code(buyValue);
  if (sell && sell === buy) throw new PappusError('SAME_ASSET', 'sell and buy must be different assets');
  const leg = (currency: string, usdIn: boolean): Leg => {
    const coin = poolCoin(net, currency);
    if (!coin) throw new PappusError('SWAP_UNAVAILABLE', `${currency} isn't issued on testnet yet`, 503);
    return { currency, contract: net.swapPools[currency], coin, usdIn };
  };
  if (sell === 'USDC' && pools.includes(buy)) return { sell, buy, legs: [leg(buy, true)] };
  if (buy === 'USDC' && pools.includes(sell)) return { sell, buy, legs: [leg(sell, false)] };
  if (pools.includes(sell) && pools.includes(buy) && net.swapRouter) return { sell, buy, legs: [leg(sell, false), leg(buy, true)] };
  const between = net.swapRouter ? `any two of USDC, ${pools.join(', ')}` : `USDC and ${pools.join(', ')}: one of sell and buy must be USDC`;
  throw new PappusError('UNSUPPORTED_PAIR', `swaps are between ${between} on testnet`);
}

/** Slippage the account accepts between the quote and the signature, in basis points. */
function parseSlippage(value: unknown): number {
  if (value === undefined || value === null) return 50;
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  const m = /^(\d)(?:\.(\d{1,2}))?$/.exec(text);
  const bps = m ? Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0') || 0) : NaN;
  if (!(bps >= 0 && bps <= 300)) throw new PappusError('TOLERANCE_TOO_HIGH', 'maxSlippagePercent must be between 0 and 3, with at most two decimals');
  return bps;
}

function parseAccount(value: unknown, field = 'account'): string {
  if (typeof value !== 'string' || !StrKey.isValidEd25519PublicKey(value)) throw new PappusError('INVALID_ACCOUNT', `${field} must be a G... Stellar account`);
  return value;
}

/** Where a swap may fill: the best of both (the default), or only one. */
export type Venue = 'fx_pool' | 'stellar_dex';

function parseVenue(value: unknown): Venue | 'best' {
  if (value === undefined || value === null || value === 'best') return 'best';
  if (value === 'fx_pool' || value === 'stellar_dex') return value;
  throw new PappusError('INVALID_VENUE', 'venue must be "best", "fx_pool" or "stellar_dex"');
}

// --- Contract errors ------------------------------------------------------------------

const CONTRACT_ERRORS: Record<number, [string, string, number]> = {
  1: ['UNSUPPORTED_PAIR', 'the pool trades only USDC and its own currency', 400],
  2: ['INVALID_AMOUNT', 'the amount is too small to give anything, or too large', 400],
  3: ['POOL_CLOSED', 'the pool is paused by its operator', 409],
  4: ['NO_REFERENCE', 'the oracle has no rate for this currency', 503],
  5: ['PRICE_STALE', 'the oracle’s rate is too old to swap at; swaps resume when it next publishes, within five minutes', 503],
  6: ['BREAKER_OPEN', 'the oracle’s rate jumped between its last two records; swaps resume once the next record agrees', 503],
  7: ['RATE_MOVED', 'the rate moved past your limit since the quote; get a new quote', 409],
  8: ['INSUFFICIENT_LIQUIDITY', 'the pool holds too little of what you’re buying; try a smaller amount', 409],
  9: ['TRADING_LIMIT', 'the pool’s 5-minute limit on net flow is reached; try a smaller amount or again in a few minutes', 409],
  10: ['TRADING_LIMIT', 'the pool’s daily limit on net flow is reached; try a smaller amount or again tomorrow (UTC)', 409],
  11: ['SWAP_UNAVAILABLE', 'the pool is misconfigured; try again later', 503],
  12: ['SWAP_UNAVAILABLE', 'the pool is misconfigured; try again later', 503],
  13: ['SWAP_UNAVAILABLE', 'the pool is misconfigured; try again later', 503],
  // An FX Reserve's own two; its 1 to 13 mean what a pool's do.
  14: ['RESERVE_AT_FLOOR', 'the reserve can’t mint that much: its backing would fall under its floor. Try a smaller amount, or sell the coin instead', 409],
  15: ['SWAP_UNAVAILABLE', 'the reserve can’t mint yet: it isn’t the coin’s admin', 503],
  // The FX Router's own errors; a pool's pass through it unchanged.
  101: ['INVALID_AMOUNT', 'the amount must be more than zero', 400],
  102: ['SWAP_UNAVAILABLE', 'the pools on this route don’t join: one doesn’t trade the coin the route holds there; try again later', 503],
  103: ['SAME_ASSET', 'sell and buy must be different assets', 400],
  104: ['RATE_MOVED', 'the rates moved past your limit since the quote; get a new quote', 409],
};

function contractError(error: unknown): unknown {
  const n =
    error instanceof SimulationError
      ? error.contractError
      : error instanceof PappusError && error.code === 'SIMULATION_FAILED'
        ? Number(/Error\(Contract, #(\d+)\)/.exec(error.message)?.[1] ?? NaN)
        : null;
  const known = n != null ? CONTRACT_ERRORS[n] : undefined;
  if (known) return new PappusError(known[0], known[1], known[2]);
  if (error instanceof PappusError && error.code === 'SIMULATION_FAILED' && /balance|trustline|insufficient/i.test(error.message)) {
    return new PappusError('INSUFFICIENT_BALANCE', 'the account doesn’t hold enough of what it’s selling', 422);
  }
  return error;
}

/**
 * A contract read, tried twice when the RPC node drops it: one dropped read among the dozen a
 * market view makes shouldn't fail the view, or mark a pool as having no price. A contract
 * that refuses (a simulation error) is an answer, not a dropped read, and isn't retried.
 */
async function readOnce(net: NetworkConfig, contract: string, method: string, args: xdr.ScVal[] = []): Promise<unknown> {
  try {
    return await chain.read(net, contract, method, args);
  } catch (error) {
    if (error instanceof SimulationError) throw error;
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    return chain.read(net, contract, method, args);
  }
}

/** How long to wait before reading again after a dropped read. */
const RETRY_MS = 250;

async function read(net: NetworkConfig, contract: string, method: string, args: xdr.ScVal[] = []): Promise<unknown> {
  try {
    return await readOnce(net, contract, method, args);
  } catch (error) {
    throw contractError(error);
  }
}

// --- Pool state -----------------------------------------------------------------------

interface RawConfig {
  spread_bps: number;
  weekend_spread_bps: number;
  max_age: bigint;
  max_jump_bps: number;
  limit_window: bigint;
  limit_day: bigint;
  active: boolean;
}
interface RawFlow {
  start: bigint;
  net: bigint;
}
interface RawReserves {
  usd: bigint;
  local: bigint;
  window: RawFlow;
  day: RawFlow;
}

export type PoolStatus = 'open' | 'paused' | 'stale' | 'breaker' | 'no_price';

interface PoolState {
  config: RawConfig;
  reserves: RawReserves;
  rate: bigint | null;
  rateAt: number | null;
  previous: bigint | null;
  status: PoolStatus;
  spreadBps: number;
  weekend: boolean;
}

/** What a pool's breakers say about the oracle's last two records, as the contract decides it. */
export function poolStatus(config: RawConfig, now: number, rate: bigint | null, rateAt: number | null, previous: bigint | null): PoolStatus {
  if (!config.active) return 'paused';
  if (rate === null || rateAt === null) return 'no_price';
  if (now - rateAt > Number(config.max_age)) return 'stale';
  if (previous === null) return 'breaker';
  const diff = rate > previous ? rate - previous : previous - rate;
  return diff * BPS > previous * BigInt(config.max_jump_bps) ? 'breaker' : 'open';
}

/** The oracle that prices a pool's coin: Reflector's FX feed, or a Treasury coin's own FX Feed. */
function poolOracle(net: NetworkConfig, currency: string): string {
  return poolCoin(net, currency)?.oracle ?? net.oracles.fx;
}

async function poolState(net: NetworkConfig, currency: string, contract: string): Promise<PoolState> {
  // A reserve's coin (pMXN) is priced by its currency's code on the oracle (MXN); a Treasury coin by its fund's (USDY).
  const asset = xdr.ScVal.scvVec([sym('Other'), sym(poolCoin(net, currency)?.fiat ?? currency)]);
  const oracle = poolOracle(net, currency);
  const [config, reserves, last] = await Promise.all([
    read(net, contract, 'config') as Promise<RawConfig>,
    read(net, contract, 'reserves') as Promise<RawReserves>,
    readOnce(net, oracle, 'lastprice', [asset]).catch(() => null) as Promise<{ price: bigint; timestamp: bigint } | null>,
  ]);
  const rate = last ? rateOf(last.price) : null;
  const rateAt = last ? Number(last.timestamp) : null;
  const before = last
    ? ((await readOnce(net, oracle, 'price', [asset, nativeToScVal(last.timestamp - BigInt(RESOLUTION_SEC), { type: 'u64' })]).catch(() => null)) as {
        price: bigint;
      } | null)
    : null;
  const previous = before ? rateOf(before.price) : null;
  const now = chain.now();
  const weekend = isWeekend(now);
  return {
    config,
    reserves,
    rate,
    rateAt,
    previous,
    status: poolStatus(config, now, rate, rateAt, previous),
    spreadBps: Number(weekend ? config.weekend_spread_bps : config.spread_bps),
    weekend,
  };
}

/** The flow of the window holding `now`: empty once the stored window has ended. */
function flowNow(flow: RawFlow, now: number, length: number): { net: bigint; start: number } {
  const start = now - (now % length);
  return Number(flow.start) === start ? { net: flow.net, start } : { net: 0n, start };
}

const STATUS_TEXT: Record<PoolStatus, string> = {
  open: 'Swapping at the oracle’s rate.',
  paused: 'Paused by the operator.',
  stale: 'Paused: the oracle’s rate is too old. Swaps resume when it next publishes.',
  breaker: 'Paused: the oracle’s rate jumped between records. Swaps resume once the next record agrees.',
  no_price: 'Paused: the oracle has no rate for this currency.',
};

function poolView(net: NetworkConfig, currency: string, contract: string, s: PoolState) {
  const now = chain.now();
  const coin = poolCoin(net, currency);
  const limit = (flow: RawFlow, length: number, max: bigint) => {
    const f = flowNow(flow, now, length);
    return {
      limit: fromStroops(max),
      net: fromStroops(f.net),
      // USDC that may still come in (people buying the currency) and go out (people selling it).
      dollarsInLeft: fromStroops(max - f.net > 0n ? max - f.net : 0n),
      dollarsOutLeft: fromStroops(max + f.net > 0n ? max + f.net : 0n),
      resetsAt: iso(f.start + length),
    };
  };
  const spread = BigInt(s.spreadBps);
  return {
    currency,
    name: CURRENCY_NAMES[currency] ?? currency,
    // A reserve mints what it sells: its local "reserves" are what it could still mint.
    kind: coin?.reserve ? 'reserve' : coin?.treasury ? 'treasury' : 'pool',
    contract,
    oracle: coin?.oracle ? { contract: coin.oracle, name: 'FX Feed (RedStone USDY/USD)' } : { contract: net.oracles.fx, name: 'Reflector FX' },
    asset: { code: currency, issuer: coin?.issuer ?? null, contract: coin ? coinContract(net, currency) : null, simulated: !!coin?.simulated },
    status: s.status,
    statusText: STATUS_TEXT[s.status],
    rate: s.rate === null ? null : formatRate(s.rate),
    rateAt: s.rateAt === null ? null : iso(s.rateAt),
    spreadPercent: percent(s.spreadBps),
    weekend: s.weekend,
    // What one dollar buys, and what one dollar costs, in the currency.
    dollarBuys: s.rate === null ? null : formatRate((s.rate * (BPS - spread)) / BPS),
    dollarCosts: s.rate === null ? null : formatRate((s.rate * BPS) / (BPS - spread)),
    reserves: { USDC: fromStroops(s.reserves.usd), [currency]: fromStroops(s.reserves.local) },
    limits: { window: limit(s.reserves.window, WINDOW_SEC, s.config.limit_window), day: limit(s.reserves.day, DAY_SEC, s.config.limit_day) },
    breakers: {
      maxAgeSec: Number(s.config.max_age),
      maxJumpPercent: percent(Number(s.config.max_jump_bps)),
      weekdaySpreadPercent: percent(Number(s.config.spread_bps)),
      weekendSpreadPercent: percent(Number(s.config.weekend_spread_bps)),
    },
  };
}

// --- API ------------------------------------------------------------------------------

export async function swapMarkets(query: { network?: unknown }) {
  const net = swapNetwork(query.network);
  const pools = await Promise.all(
    Object.entries(net.swapPools).map(async ([currency, contract]) => poolView(net, currency, contract, await poolState(net, currency, contract))),
  );
  return {
    network: net.name,
    oracle: { contract: net.oracles.fx, name: 'Reflector FX', resolutionSec: RESOLUTION_SEC },
    settlementAsset: { code: 'USDC', contract: tokenContract(net, 'USDC') },
    // Swaps between two currencies run through it: the first pool, then the second.
    router: net.swapRouter ? { contract: net.swapRouter, name: 'FX Router' } : null,
    pools,
  };
}

interface Terms {
  net: NetworkConfig;
  pair: Pair;
  /** What's sold; or, buying exactly, what's bought. */
  amount: bigint;
  exact: 'sell' | 'buy';
  venue: Venue | 'best';
}

function parseTerms(input: Record<string, unknown>): Terms {
  const net = swapNetwork(input.network);
  const pair = parsePair(net, input.sell, input.buy);
  const given = (v: unknown) => v !== undefined && v !== null && v !== '';
  const text = (v: unknown) => (typeof v === 'number' ? String(v) : (v as string));
  if (given(input.amount) && given(input.buyAmount)) {
    throw new PappusError('INVALID_AMOUNT', 'give amount (what you sell) or buyAmount (exactly what’s bought), not both');
  }
  const exact = given(input.buyAmount) ? 'buy' : 'sell';
  const amount = exact === 'buy' ? toStroops(text(input.buyAmount), 'buyAmount') : toStroops(text(input.amount), 'amount');
  return { net, pair, amount, exact, venue: parseVenue(input.venue) };
}

interface RawQuote {
  rate: bigint;
  rate_at: bigint;
  spread_bps: number;
  amount_out: bigint;
  fee: bigint;
}

/** The router's arguments for a route: the coin sold, then the pools in order. */
const routeArgs = (net: NetworkConfig, pair: Pair) => [
  new Address(coinContract(net, pair.sell)).toScVal(),
  xdr.ScVal.scvVec(pair.legs.map((l) => new Address(l.contract).toScVal())),
];

/** Each leg's quote: one pool's own, or the router's, leg by leg. */
async function legQuotes(net: NetworkConfig, pair: Pair, amount: bigint): Promise<RawQuote[]> {
  const amountVal = nativeToScVal(amount, { type: 'i128' });
  if (pair.legs.length === 1) {
    const [leg] = pair.legs;
    return [(await read(net, leg.contract, 'quote', [new Address(coinContract(net, pair.sell)).toScVal(), amountVal])) as RawQuote];
  }
  const route = (await read(net, net.swapRouter!, 'quote', [...routeArgs(net, pair), amountVal])) as { legs: RawQuote[] };
  return route.legs;
}

/** A venue's figure: what the amount sold gives, or, buying exactly, what the amount bought costs. */
const better = (exact: 'sell' | 'buy', a: bigint, b: bigint) => (exact === 'buy' ? a < b : a > b);

/**
 * The order book's best fill for the whole pair: the most a sale gives (strict-send), or the least an
 * exact buy costs (strict-receive). Null when it has no path, or Horizon doesn't answer.
 */
async function orderBook(net: NetworkConfig, pair: Pair, t: Terms): Promise<{ figure: bigint; path: PathAsset[] } | null> {
  const from = poolCoin(net, pair.sell)!;
  const to = poolCoin(net, pair.buy)!;
  try {
    const options =
      t.exact === 'buy'
        ? (await chain.dexCost(net, from, to, t.amount)).map((c) => ({ figure: c.amountIn, path: c.path }))
        : (await chain.dex(net, from, to, t.amount)).map((r) => ({ figure: r.amountOut, path: r.path }));
    return options.reduce<{ figure: bigint; path: PathAsset[] } | null>((best, o) => (!best || better(t.exact, o.figure, best.figure) ? o : best), null);
  } catch {
    return null;
  }
}

/** What the pools charge in the coin sold for at least `target` of the coin bought: each leg's fill run backwards, last leg first. */
function routeCost(pair: Pair, target: bigint, prices: Array<{ rate: bigint | null; spreadBps: number }>): bigint | null {
  let need: bigint | null = target;
  for (let i = pair.legs.length - 1; i >= 0 && need !== null; i--) {
    const { rate, spreadBps } = prices[i];
    need = rate === null ? null : fillIn(pair.legs[i].usdIn, need, rate, spreadBps);
  }
  return need;
}

/** The pools' price for an exact buy, confirmed by the contracts' own quote for the amount it sells. */
async function exactBuy(net: NetworkConfig, pair: Pair, target: bigint, states: PoolState[]): Promise<{ poolIn: bigint; quotes: RawQuote[] }> {
  let poolIn = routeCost(pair, target, states);
  if (poolIn === null) {
    // No rate to run backwards: the contract's own quote says why (stale, no price), else say it plainly.
    await legQuotes(net, pair, UNIT);
    throw new PappusError('NO_REFERENCE', 'the oracle has no rate for this currency', 503);
  }
  let quotes = await legQuotes(net, pair, poolIn);
  if (quotes[quotes.length - 1].amount_out < target) {
    // The contract priced from a newer record (or the weekend spread began): run its own figures backwards.
    poolIn = routeCost(pair, target, quotes.map((q) => ({ rate: q.rate, spreadBps: Number(q.spread_bps) })))!;
    quotes = await legQuotes(net, pair, poolIn);
    if (quotes[quotes.length - 1].amount_out < target) throw new PappusError('RATE_MOVED', 'the rate moved while pricing; get a new quote', 409);
  }
  return { poolIn, quotes };
}

/** Throws why the pools can't fill this now: paused, short of what's bought, or past a trading limit. */
function checkPools(pair: Pair, amount: bigint, quotes: RawQuote[], states: PoolState[], now: number) {
  const routed = pair.legs.length > 1;
  pair.legs.forEach((leg, i) => {
    const q = quotes[i];
    const state = states[i];
    const pool = routed ? `the ${leg.currency} pool` : 'the pool';
    if (state.status === 'paused') throw new PappusError('POOL_CLOSED', `${pool} is paused by its operator`, 409);
    // The contract's quote leaves inventory and limits to the swap; say so now rather than at signing.
    const inventory = leg.usdIn ? state.reserves.local : state.reserves.usd;
    if (q.amount_out > inventory) {
      throw new PappusError('INSUFFICIENT_LIQUIDITY', `${pool} holds ${fromStroops(inventory)} ${leg.usdIn ? leg.currency : 'USDC'}; try a smaller amount`, 409);
    }
    const amountIn = i === 0 ? amount : quotes[i - 1].amount_out;
    const dollars = leg.usdIn ? amountIn : -q.amount_out;
    for (const [flow, length, max, label] of [
      [state.reserves.window, WINDOW_SEC, state.config.limit_window, '5-minute'],
      [state.reserves.day, DAY_SEC, state.config.limit_day, 'daily'],
    ] as const) {
      const f = flowNow(flow, now, length);
      const after = f.net + dollars;
      if ((after < 0n ? -after : after) > max) {
        throw new PappusError('TRADING_LIMIT', `${pool}’s ${label} limit on net flow is reached; try a smaller amount or after ${iso(f.start + length)}`, 409, {
          resetsAt: iso(f.start + length),
          ...(routed ? { pool: leg.currency } : {}),
        });
      }
    }
  });
}

async function quoteTerms(t: Terms) {
  const { net, pair, venue, exact } = t;
  const buying = exact === 'buy';
  // The pools' quote is the oracle's rate less each pool's spread: the price every venue must meet. It
  // fails when the oracle has no fresh, steady rate, and then nothing swaps.
  const states$ = Promise.all(pair.legs.map((l) => poolState(net, l.currency, l.contract)));
  const [priced, states, book] = await Promise.all([
    buying ? states$.then((s) => exactBuy(net, pair, t.amount, s)) : legQuotes(net, pair, t.amount).then((quotes) => ({ poolIn: t.amount, quotes })),
    states$,
    venue === 'fx_pool' ? null : orderBook(net, pair, t),
  ]);
  const { poolIn, quotes } = priced;
  const routed = pair.legs.length > 1;
  const last = quotes[quotes.length - 1];
  const poolOut = last.amount_out;
  let refusal: PappusError | null = null;
  try {
    checkPools(pair, poolIn, quotes, states, chain.now());
  } catch (error) {
    if (!(error instanceof PappusError)) throw error;
    refusal = error;
  }

  // The order book fills when it gives more (or, buying exactly, costs less) than the pools, or when they
  // can't fill; never on worse terms.
  const poolFigure = buying ? poolIn : poolOut;
  const figureAsset = buying ? pair.sell : pair.buy;
  const bookFills = book !== null && !better(exact, poolFigure, book.figure);
  const onBook = venue === 'stellar_dex' || (venue === 'best' && bookFills && (refusal !== null || better(exact, book.figure, poolFigure)));
  const bookTerms = (figure: bigint) =>
    buying ? `the order book charges ${fromStroops(figure)} ${pair.sell}` : `the order book gives ${fromStroops(figure)} ${pair.buy}`;
  if (onBook && !bookFills) {
    throw book === null
      ? new PappusError('NO_ROUTE', `the Stellar order book has no path from ${pair.sell} to ${pair.buy} for this amount right now`, 422)
      : new PappusError(
          'NO_SAFE_ROUTE',
          buying
            ? `${bookTerms(book.figure)}, more than the ${fromStroops(poolFigure)} the pools charge at the oracle’s rate`
            : `${bookTerms(book.figure)}, less than the ${fromStroops(poolFigure)} the pools give at the oracle’s rate`,
          422,
          { orderBook: fromStroops(book.figure), [buying ? 'ceiling' : 'floor']: fromStroops(poolFigure) },
        );
  }
  if (!onBook && refusal) {
    if (venue === 'fx_pool' || book === null) throw refusal;
    const details = (refusal.details ?? {}) as Record<string, unknown>;
    throw new PappusError(refusal.code, `${refusal.message}; ${bookTerms(book.figure)}, ${buying ? 'above' : 'below'} the pools’ price`, refusal.status, {
      ...details,
      orderBook: fromStroops(book.figure),
    });
  }
  const amountIn = buying && onBook ? book!.figure : poolIn;
  const amountOut = buying ? (onBook ? t.amount : poolOut) : onBook ? book!.figure : poolOut;

  const legView = (leg: Leg, q: RawQuote, i: number) => {
    const sold = leg.usdIn ? 'USDC' : leg.currency;
    const bought = leg.usdIn ? leg.currency : 'USDC';
    return {
      pool: leg.contract,
      sell: { asset: sold, amount: fromStroops(i === 0 ? poolIn : quotes[i - 1].amount_out) },
      buy: { asset: bought, amount: fromStroops(q.amount_out) },
      rate: formatRate(q.rate),
      rateAt: iso(q.rate_at),
      spreadPercent: percent(Number(q.spread_bps)),
      fee: { asset: bought, amount: fromStroops(q.fee) },
    };
  };
  // The oracle's rate: units of the currency per dollar, or between two currencies, units bought per unit sold.
  const [first] = quotes;
  const single = pair.legs[0];
  const rate = routed ? (last.rate * ONE) / first.rate : first.rate;
  const atOracle = routed ? (amountIn * last.rate) / first.rate : single.usdIn ? (amountIn * first.rate) / ONE : (amountIn * ONE) / first.rate;
  const effective = routed || single.usdIn ? (amountOut * ONE) / amountIn : (amountIn * ONE) / amountOut;
  const view = {
    network: net.name,
    sell: { asset: pair.sell, amount: fromStroops(amountIn) },
    buy: { asset: pair.buy, amount: fromStroops(amountOut) },
    // Which side the request fixed: the amount sold, or exactly the amount bought.
    exact,
    venue: (onBook ? 'stellar_dex' : 'fx_pool') as Venue,
    // The pool contract, or the router between two currencies; null on the order book.
    contract: onBook ? null : routed ? net.swapRouter! : single.contract,
    rate: formatRate(rate),
    rateUnit: routed ? `${pair.buy} per ${pair.sell}` : `${single.currency} per USDC`,
    // The older of the oracle rates the swap is priced from.
    rateAt: iso(quotes.reduce((at, q) => (q.rate_at < at ? q.rate_at : at), first.rate_at)),
    // Each pool keeps its spread on its own leg; the order book's price is its own.
    spreadPercent: onBook ? null : percent(quotes.reduce((sum, q) => sum + Number(q.spread_bps), 0)),
    // What the swap gives up against the oracle's rate.
    fee: { asset: pair.buy, amount: fromStroops(atOracle > amountOut ? atOracle - amountOut : 0n) },
    // Units of the currency per dollar this swap actually gets (or pays); between two currencies, units bought per unit sold.
    effectiveRate: formatRate(effective),
    ...(routed && !onBook ? { via: { asset: 'USDC', amount: fromStroops(first.amount_out) } } : {}),
    route: onBook ? [] : pair.legs.map((leg, i) => legView(leg, quotes[i], i)),
    ...(onBook ? { path: book!.path.map((p) => p.code) } : {}),
    // What each venue gives for the amount sold (or, buying exactly, charges for the amount bought): the
    // pools' figure is the limit for both.
    compared: {
      fxPool: { asset: figureAsset, amount: fromStroops(poolFigure), available: refusal === null, ...(refusal ? { reason: refusal.message } : {}) },
      stellarDex:
        venue === 'fx_pool'
          ? null
          : book === null
            ? { asset: figureAsset, amount: null, available: false, reason: 'no order book path for this amount' }
            : {
                asset: figureAsset,
                amount: fromStroops(book.figure),
                available: bookFills,
                ...(bookFills ? {} : { reason: buying ? 'costs more than the pools at the oracle’s rate' : 'below the pools’ price at the oracle’s rate' }),
              },
    },
    weekend: states[0].weekend,
    simulated: pair.legs.some((l) => !!l.coin.simulated),
  };
  return { amountIn, amountOut, poolIn, poolOut, path: onBook ? book!.path : null, view };
}

export async function quoteSwap(input: Record<string, unknown>) {
  return (await quoteTerms(parseTerms(input))).view;
}

/** An unsigned changeTrust for `coin`, for an account that can't yet hold it. */
async function trustlineXdr(net: NetworkConfig, account: string, info: AccountInfo, coin: Stablecoin): Promise<string> {
  const tx = new TransactionBuilder(new Account(account, info.sequence), { fee: '10000', networkPassphrase: net.passphrase })
    .addOperation(Operation.changeTrust({ asset: new Asset(coin.code, coin.issuer) }))
    .setTimeout(300)
    .build();
  return tx.toXDR();
}

/**
 * A Pappus Account's swap: always through the FX Router (the route an owner names for its
 * agents with set_swaps), on the pools only, since a contract account can't send a path
 * payment. Returns the router call for the account, or one of its agents, to authorize.
 */
export async function accountSwapCall(account: string, input: Record<string, unknown>) {
  const t = parseTerms({ ...input, network: 'testnet', venue: 'fx_pool' });
  const { net, pair } = t;
  if (!net.swapRouter) throw new PappusError('SWAP_UNAVAILABLE', 'account swaps run through the FX Router, which isn’t deployed here yet', 503);
  const toValue = input.to;
  const to = toValue === undefined || toValue === null || toValue === '' ? account : String(toValue);
  if (!StrKey.isValidEd25519PublicKey(to) && !StrKey.isValidContract(to)) throw new PappusError('INVALID_ACCOUNT', 'to must be a G... or C... address');
  const slippageBps = parseSlippage(input.maxSlippagePercent);
  const q = await quoteTerms(t);
  // Buying exactly: the quoted amount in, the whole amount bought as the minimum. Otherwise the quote less slippage.
  const minOut = t.exact === 'buy' ? t.amount : (q.amountOut * (BPS - BigInt(slippageBps))) / BPS;
  return {
    contract: net.swapRouter,
    fn: 'swap',
    args: [new Address(account).toScVal(), ...routeArgs(net, pair), nativeToScVal(q.amountIn, { type: 'i128' }), nativeToScVal(minOut, { type: 'i128' }), new Address(to).toScVal()],
    quote: { ...q.view, contract: net.swapRouter, ...(to !== account ? { to } : {}), minReceived: { asset: pair.buy, amount: fromStroops(minOut) } },
  };
}

/** The API error for an FX Pool or FX Router contract error number, if it is one of theirs. */
export function swapContractError(code: number): PappusError | null {
  const known = CONTRACT_ERRORS[code];
  return known ? new PappusError(known[0], known[1], known[2]) : null;
}

/** The pools and router agents may swap through, for set_swaps. */
export function swapRoute(net: NetworkConfig): { router: string; pools: string[] } {
  if (!net.swapRouter || !Object.keys(net.swapPools).length) throw new PappusError('SWAP_UNAVAILABLE', 'no FX Router and pools are deployed here yet', 503);
  return { router: net.swapRouter, pools: Object.values(net.swapPools) };
}

export async function buildSwap(input: Record<string, unknown>) {
  const t = parseTerms(input);
  const account = parseAccount(input.account);
  // Whoever receives what's bought: the account itself, or someone it pays in their currency.
  const to = input.to === undefined || input.to === null || input.to === '' ? account : parseAccount(input.to, 'to');
  const slippageBps = parseSlippage(input.maxSlippagePercent);
  const { net, pair } = t;
  if (to !== account && !net.swapRouter) throw new PappusError('SWAP_UNAVAILABLE', 'paying another account needs the FX Router, which isn’t deployed here yet', 503);
  const q = await quoteTerms(t);

  const [info, payee] = await Promise.all([chain.account(net, account), to === account ? null : chain.account(net, to)]);
  if (!info) throw new PappusError('SOURCE_NOT_FOUND', `${account.slice(0, 6)}… doesn't exist on testnet yet; fund it with friendbot first`, 404);
  const sellCoin = poolCoin(net, pair.sell)!;
  const buyCoin = poolCoin(net, pair.buy)!;
  const held = balanceOf(info, sellCoin);
  if (held === null || held < q.amountIn) {
    throw new PappusError('INSUFFICIENT_BALANCE', `${account.slice(0, 6)}… holds ${fromStroops(held ?? 0n)} ${pair.sell} and the swap sells ${fromStroops(q.amountIn)}`, 422);
  }
  if (to === account && balanceOf(info, buyCoin) === null) {
    throw new PappusError(
      'TRUSTLINE_REQUIRED',
      `${account.slice(0, 6)}… can't hold ${pair.buy} yet: sign details.xdr (a trustline) first, then build the swap again`,
      409,
      { asset: pair.buy, issuer: buyCoin.issuer, xdr: await trustlineXdr(net, account, info, buyCoin), networkPassphrase: net.passphrase },
    );
  }
  if (to !== account) {
    // Only the recipient can add a trustline to its own account.
    if (!payee) throw new PappusError('DESTINATION_NOT_FOUND', `${to.slice(0, 6)}… doesn't exist on testnet`, 422);
    if (balanceOf(payee, buyCoin) === null) {
      throw new PappusError('DESTINATION_NO_TRUSTLINE', `${to.slice(0, 6)}… can't hold ${pair.buy} yet: it needs a ${pair.buy} trustline before it can be paid`, 422, {
        asset: pair.buy,
        issuer: buyCoin.issuer,
      });
    }
  }

  const slipped = (q.amountOut * (BPS - BigInt(slippageBps))) / BPS;
  let minOut = slipped;
  // Buying exactly: the most it may spend. On the order book, the quote plus slippage but never more than
  // the pools charge; on the pools, the quoted amount itself, with the whole amount bought as the minimum.
  let maxSent: bigint | null = null;
  let unsigned: string;
  if (q.path && t.exact === 'buy') {
    const upTo = (q.amountIn * (BPS + BigInt(slippageBps))) / BPS;
    maxSent = upTo < q.poolIn ? upTo : q.poolIn;
    minOut = q.amountOut;
    unsigned = buildGuardedStrictReceive(net, {
      source: account,
      sequence: info.sequence,
      destination: to,
      from: sellCoin,
      to: buyCoin,
      amountOut: q.amountOut,
      sendMax: maxSent,
      path: q.path,
    }).toXDR();
  } else if (q.path) {
    // On the order book the pools' price is the floor: the network fails the payment rather than deliver less.
    minOut = slipped > q.poolOut ? slipped : q.poolOut;
    unsigned = buildGuardedPathPayment(net, {
      source: account,
      sequence: info.sequence,
      destination: to,
      from: sellCoin,
      to: buyCoin,
      amountIn: q.amountIn,
      destMin: minOut,
      path: q.path,
    }).toXDR();
  } else {
    if (t.exact === 'buy') {
      // The pools sell for exactly the quoted amount; a worse rate before signing fails rather than pay short.
      maxSent = q.amountIn;
      minOut = t.amount;
    }
    const amounts = [nativeToScVal(q.amountIn, { type: 'i128' }), nativeToScVal(minOut, { type: 'i128' })];
    try {
      const tx =
        pair.legs.length === 1 && to === account
          ? await chain.prepare(net, account, pair.legs[0].contract, 'swap', [new Address(account).toScVal(), new Address(coinContract(net, pair.sell)).toScVal(), ...amounts])
          : // The router: the account signs for the route and the coin it sells; any dollars in the middle stay between the pools.
            await chain.prepare(net, account, net.swapRouter!, 'swap', [new Address(account).toScVal(), ...routeArgs(net, pair), ...amounts, new Address(to).toScVal()]);
      unsigned = tx.toXDR();
    } catch (error) {
      throw contractError(error);
    }
  }
  return {
    ...q.view,
    // Paying another account always runs through the router, even with one pool.
    ...(to !== account && !q.path ? { contract: net.swapRouter! } : {}),
    account,
    ...(to !== account ? { to } : {}),
    minReceived: { asset: pair.buy, amount: fromStroops(minOut) },
    ...(maxSent !== null ? { maxSent: { asset: pair.sell, amount: fromStroops(maxSent) } } : {}),
    xdr: unsigned,
    networkPassphrase: net.passphrase,
    submit: 'Sign the transaction in the wallet, then POST it to /v1/transactions',
  };
}
