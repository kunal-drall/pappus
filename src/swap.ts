// Swaps: the FX Pool contract (contracts/fx-pool), a fixed-price market maker between
// USDC and a local-currency coin at Reflector's FX rate plus a known spread. However
// thin the order book is, a swap fills at the published rate. Between two local
// currencies the FX Router (contracts/fx-router) runs both pools in one transaction:
// the first coin for dollars, the dollars for the second. Pappus builds the unsigned
// transaction; the account signs it in its own wallet.
//
//   GET  /v1/swaps/markets      each pool: the oracle rate, what a dollar buys and costs,
//                               reserves, what the trading limits still allow, and status
//   POST /v1/swaps/quote        { sell, buy, amount } -> what the contracts give right now
//   POST /v1/swaps              { ...quote, account, maxSlippagePercent? } -> unsigned XDR
//
// The pool stops itself when the oracle's rate is stale or jumps between records (circuit
// breakers), caps the net dollars in or out per 5 minutes and per day (trading limits),
// and widens its spread while FX markets are shut at the weekend instead of closing.
// Pricing mirrors the contract; test/swap.test.ts checks it against the contract's vectors.
//
// Testnet only: the pools trade simulated coins (pesos, reais) from the Pappus test issuer.

import { Account, Address, Asset, Operation, StrKey, TransactionBuilder, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { fromStroops, toStroops } from './amount.ts';
import { SIMULATED_CORRIDORS, SWAP_ONLY_COINS, isNetworkName, network, type NetworkConfig, type Stablecoin } from './config.ts';
import { PappusError } from './errors.ts';
import { tokenContract } from './account.ts';
import { balanceOf, loadAccount, type AccountInfo } from './horizon.ts';
import { SimulationError, prepareContractCall, simulateRead } from './soroban.ts';

/** Rates are units of the currency per US dollar, with 14 decimals. */
export const RATE_DECIMALS = 14;
const ONE = 10n ** BigInt(RATE_DECIMALS);
const BPS = 10_000n;
const WINDOW_SEC = 300;
const DAY_SEC = 86_400;
const RESOLUTION_SEC = 300;
const CURRENCY_NAMES: Record<string, string> = Object.fromEntries([...SIMULATED_CORRIDORS, ...SWAP_ONLY_COINS].map((c) => [c.code, c.currency]));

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
  const code = (v: unknown) => (typeof v === 'string' ? v.trim().toUpperCase() : '');
  const sell = code(sellValue);
  const buy = code(buyValue);
  const pools = Object.keys(net.swapPools);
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

function parseAccount(value: unknown): string {
  if (typeof value !== 'string' || !StrKey.isValidEd25519PublicKey(value)) throw new PappusError('INVALID_ACCOUNT', 'account must be a G... Stellar account');
  return value;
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
  // The FX Router's own errors; a pool's pass through it unchanged.
  101: ['INVALID_AMOUNT', 'the amount must be more than zero', 400],
  102: ['SWAP_UNAVAILABLE', 'the two pools trade different dollar coins; try again later', 503],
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

async function read(net: NetworkConfig, contract: string, method: string, args: xdr.ScVal[] = []): Promise<unknown> {
  try {
    return await chain.read(net, contract, method, args);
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

async function poolState(net: NetworkConfig, currency: string, contract: string): Promise<PoolState> {
  const asset = xdr.ScVal.scvVec([sym('Other'), sym(currency)]);
  const [config, reserves, last] = await Promise.all([
    read(net, contract, 'config') as Promise<RawConfig>,
    read(net, contract, 'reserves') as Promise<RawReserves>,
    chain.read(net, net.oracles.fx, 'lastprice', [asset]).catch(() => null) as Promise<{ price: bigint; timestamp: bigint } | null>,
  ]);
  const rate = last ? rateOf(last.price) : null;
  const rateAt = last ? Number(last.timestamp) : null;
  const before = last
    ? ((await chain.read(net, net.oracles.fx, 'price', [asset, nativeToScVal(last.timestamp - BigInt(RESOLUTION_SEC), { type: 'u64' })]).catch(() => null)) as {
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
    contract,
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
  amount: bigint;
}

function parseTerms(input: Record<string, unknown>): Terms {
  const net = swapNetwork(input.network);
  const pair = parsePair(net, input.sell, input.buy);
  const amount = toStroops(typeof input.amount === 'number' ? String(input.amount) : (input.amount as string), 'amount');
  return { net, pair, amount };
}

interface RawQuote {
  rate: bigint;
  rate_at: bigint;
  spread_bps: number;
  amount_out: bigint;
  fee: bigint;
}

/** Each leg's quote: one pool's own, or the router's two in a row. */
async function legQuotes(net: NetworkConfig, pair: Pair, amount: bigint): Promise<RawQuote[]> {
  const amountVal = nativeToScVal(amount, { type: 'i128' });
  if (pair.legs.length === 1) {
    const [leg] = pair.legs;
    const sellToken = coinContract(net, leg.usdIn ? 'USDC' : leg.currency);
    return [(await read(net, leg.contract, 'quote', [new Address(sellToken).toScVal(), amountVal])) as RawQuote];
  }
  const [first, second] = pair.legs;
  const route = (await read(net, net.swapRouter!, 'quote', [new Address(first.contract).toScVal(), new Address(second.contract).toScVal(), amountVal])) as {
    first: RawQuote;
    second: RawQuote;
  };
  return [route.first, route.second];
}

async function quoteTerms(t: Terms) {
  const { net, pair, amount } = t;
  const [quotes, states] = await Promise.all([legQuotes(net, pair, amount), Promise.all(pair.legs.map((l) => poolState(net, l.currency, l.contract)))]);
  const now = chain.now();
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

  const last = quotes[quotes.length - 1];
  const legView = (leg: Leg, q: RawQuote, i: number) => {
    const sold = leg.usdIn ? 'USDC' : leg.currency;
    const bought = leg.usdIn ? leg.currency : 'USDC';
    return {
      pool: leg.contract,
      sell: { asset: sold, amount: fromStroops(i === 0 ? amount : quotes[i - 1].amount_out) },
      buy: { asset: bought, amount: fromStroops(q.amount_out) },
      rate: formatRate(q.rate),
      rateAt: iso(q.rate_at),
      spreadPercent: percent(Number(q.spread_bps)),
      fee: { asset: bought, amount: fromStroops(q.fee) },
    };
  };
  const shared = {
    network: net.name,
    sell: { asset: pair.sell, amount: fromStroops(amount) },
    buy: { asset: pair.buy, amount: fromStroops(last.amount_out) },
    weekend: states[0].weekend,
    simulated: pair.legs.some((l) => !!l.coin.simulated),
    route: pair.legs.map((leg, i) => legView(leg, quotes[i], i)),
  };
  if (!routed) {
    const [leg] = pair.legs;
    const q = quotes[0];
    return {
      amountOut: q.amount_out,
      view: {
        ...shared,
        contract: leg.contract,
        rate: formatRate(q.rate),
        rateUnit: `${leg.currency} per USDC`,
        rateAt: iso(q.rate_at),
        spreadPercent: percent(Number(q.spread_bps)),
        fee: { asset: pair.buy, amount: fromStroops(q.fee) },
        // Units of the currency per dollar this swap actually gets (or pays).
        effectiveRate: formatRate(leg.usdIn ? (q.amount_out * ONE) / amount : (amount * ONE) / q.amount_out),
      },
    };
  }
  // Between two currencies, rates are units of the one bought per unit of the one sold.
  const [first, second] = quotes;
  const crossRate = (second.rate * ONE) / first.rate;
  const atOracle = (amount * second.rate) / first.rate;
  return {
    amountOut: last.amount_out,
    view: {
      ...shared,
      contract: net.swapRouter!,
      via: { asset: 'USDC', amount: fromStroops(first.amount_out) },
      rate: formatRate(crossRate),
      rateUnit: `${pair.buy} per ${pair.sell}`,
      // The older of the two oracle rates.
      rateAt: iso(first.rate_at < second.rate_at ? first.rate_at : second.rate_at),
      // Each pool keeps its spread on its own leg.
      spreadPercent: percent(Number(first.spread_bps) + Number(second.spread_bps)),
      fee: { asset: pair.buy, amount: fromStroops(atOracle > last.amount_out ? atOracle - last.amount_out : 0n) },
      effectiveRate: formatRate((last.amount_out * ONE) / amount),
    },
  };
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

export async function buildSwap(input: Record<string, unknown>) {
  const t = parseTerms(input);
  const account = parseAccount(input.account);
  const slippageBps = parseSlippage(input.maxSlippagePercent);
  const { net, pair, amount } = t;
  const { amountOut, view } = await quoteTerms(t);

  const info = await chain.account(net, account);
  if (!info) throw new PappusError('SOURCE_NOT_FOUND', `${account.slice(0, 6)}… doesn't exist on testnet yet; fund it with friendbot first`, 404);
  const sellCoin = poolCoin(net, pair.sell)!;
  const buyCoin = poolCoin(net, pair.buy)!;
  const held = balanceOf(info, sellCoin);
  if (held === null || held < amount) {
    throw new PappusError('INSUFFICIENT_BALANCE', `${account.slice(0, 6)}… holds ${fromStroops(held ?? 0n)} ${pair.sell} and the swap sells ${fromStroops(amount)}`, 422);
  }
  if (balanceOf(info, buyCoin) === null) {
    throw new PappusError(
      'TRUSTLINE_REQUIRED',
      `${account.slice(0, 6)}… can't hold ${pair.buy} yet: sign details.xdr (a trustline) first, then build the swap again`,
      409,
      { asset: pair.buy, issuer: buyCoin.issuer, xdr: await trustlineXdr(net, account, info, buyCoin), networkPassphrase: net.passphrase },
    );
  }

  const minOut = (amountOut * (BPS - BigInt(slippageBps))) / BPS;
  const amounts = [nativeToScVal(amount, { type: 'i128' }), nativeToScVal(minOut, { type: 'i128' })];
  let tx;
  try {
    tx =
      pair.legs.length === 1
        ? await chain.prepare(net, account, pair.legs[0].contract, 'swap', [new Address(account).toScVal(), new Address(coinContract(net, pair.sell)).toScVal(), ...amounts])
        : // The router: the account signs for the route and the coin it sells; the dollars stay between the pools.
          await chain.prepare(net, account, net.swapRouter!, 'swap', [
            new Address(account).toScVal(),
            ...pair.legs.map((l) => new Address(l.contract).toScVal()),
            ...amounts,
          ]);
  } catch (error) {
    throw contractError(error);
  }
  return {
    ...view,
    account,
    minReceived: { asset: pair.buy, amount: fromStroops(minOut) },
    xdr: tx.toXDR(),
    networkPassphrase: net.passphrase,
    submit: 'Sign the transaction in the wallet, then POST it to /v1/transactions',
  };
}
