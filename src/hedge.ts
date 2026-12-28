// Rate locks: the FX Hedge contract (contracts/fx-hedge) for businesses that will buy
// or sell US dollars later. A business locks a rate today; at maturity the hedge
// settles the difference from Reflector's FX rate in USDC, within the margin each side
// put up. Pappus builds the unsigned transactions; the business signs in its wallet.
//
//   GET  /v1/hedges/markets            currencies, spot and forward rates, the pool
//   POST /v1/hedges/quote              price a hedge from the contract itself
//   POST /v1/hedges                    build the unsigned `open` call for the business
//   GET  /v1/hedges?account=G…         the account's hedges, with a mark at today's rate
//   GET  /v1/hedges/:id                one hedge
//   POST /v1/hedges/:id/settle         build an unsigned `settle` call (anyone may settle)
//   POST /v1/hedges/claim              build a `claim` for what a settlement couldn't deliver
//
// A keeper (settleMatured) settles every matured hedge with the operator's key, so
// no hedge waits for its owner and no losing side can let one lapse into a void.
//
// Testnet only. A rate lock is a derivative; mainnet waits for a licensed offering.
// Pricing and settlement mirror the contract; test/hedge.test.ts checks the mirror
// against the contract's own test vectors.

import { Address, StrKey, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { fromStroops, fromUnits, toStroops } from './amount.ts';
import { isNetworkName, network, type NetworkConfig } from './config.ts';
import { PappusError } from './errors.ts';
import { relayer, tokenContract } from './account.ts';
import { SimulationError, prepareContractCall, signAndSubmit, simulateRead } from './soroban.ts';

/** Every rate the contract returns has 14 decimals: units of the currency per US dollar. */
export const RATE_DECIMALS = 14;
const RATE_SCALE = 10n ** BigInt(RATE_DECIMALS);
const BPS = 10_000n;
const YEAR = 31_536_000n;
/** How long after maturity the oracle still has the fixing (it keeps about 21 hours). The keeper settles well before. */
export const SETTLE_WINDOW_SEC = 20 * 3600;

/** The contract's limits on testnet. Mirrors its `Policy`. */
export const HEDGE_POLICY = {
  minTenorSec: 600,
  maxTenorSec: 90 * 86_400,
  // One oracle period plus a minute: a rate is never locked from a price the market has left behind.
  maxAgeSec: 360,
  minCapBps: 500,
  maxCapBps: 5_000,
};

/**
 * Markets the testnet pool offers. Carry is the yearly forward premium the pool's
 * operator charges for the currency (roughly its interest rate minus the dollar's);
 * these testnet values are illustrative, set by Pappus as the pool's operator.
 */
export const HEDGE_MARKETS = [
  { currency: 'ARS', name: 'Argentine peso', carryBps: 3_000, spreadBps: 50, minAmount: '10', maxAmount: '1000' },
  { currency: 'BRL', name: 'Brazilian real', carryBps: 1_100, spreadBps: 30, minAmount: '10', maxAmount: '1000' },
  { currency: 'MXN', name: 'Mexican peso', carryBps: 350, spreadBps: 25, minAmount: '10', maxAmount: '1000' },
  { currency: 'EUR', name: 'Euro', carryBps: -150, spreadBps: 10, minAmount: '10', maxAmount: '1000' },
] as const;
const CURRENCY_NAMES: Record<string, string> = Object.fromEntries(HEDGE_MARKETS.map((m) => [m.currency, m.name]));

export type Side = 'buy_usd' | 'sell_usd';
const SIDES: Record<Side, string> = { buy_usd: 'BuyUsd', sell_usd: 'SellUsd' };
const SIDE_OF: Record<string, Side> = { BuyUsd: 'buy_usd', SellUsd: 'sell_usd' };

/** Chain access, replaceable in tests. */
export const chain = {
  read: simulateRead,
  prepare: prepareContractCall,
  submit: signAndSubmit,
  now: () => Math.floor(Date.now() / 1000),
};

// --- Pricing and settlement (mirror the contract) -----------------------------------

/** Units of the currency per dollar from an oracle price of one unit in dollars. */
export function toRate(price: bigint, decimals = 14): bigint {
  if (price <= 0n) throw new PappusError('NO_REFERENCE', 'the oracle has no price for this currency', 503);
  return 10n ** BigInt(decimals + RATE_DECIMALS) / price;
}

/** Spot carried over `tenorSec` at `carryBps` a year. */
export function forwardRate(spot: bigint, carryBps: number, tenorSec: number): bigint {
  return spot + (spot * BigInt(carryBps) * BigInt(tenorSec)) / (BPS * YEAR);
}

/** The forward with the pool's spread against the business. */
export function lockedRate(forward: bigint, side: Side, spreadBps: number): bigint {
  const spread = (forward * BigInt(spreadBps)) / BPS;
  return side === 'buy_usd' ? forward + spread : forward - spread;
}

/** Floor division, as Rust's `div_euclid` for a positive divisor. */
const floorDiv = (a: bigint, b: bigint) => (a >= 0n ? a / b : -((-a + b - 1n) / b));

/** What the business receives (positive) or pays (negative), within its margin. */
export function settlement(side: Side, notional: bigint, rate: bigint, fixing: bigint, margin: bigint): bigint {
  const diff = side === 'buy_usd' ? fixing - rate : rate - fixing;
  const raw = floorDiv(notional * diff, fixing);
  return raw > margin ? margin : raw < -margin ? -margin : raw;
}

// --- Inputs -------------------------------------------------------------------------

function hedgeNetwork(value: unknown): NetworkConfig {
  const name = value ?? 'testnet';
  if (!isNetworkName(name)) throw new PappusError('INVALID_NETWORK', 'network must be "testnet" or "mainnet"');
  if (name !== 'testnet') throw new PappusError('TESTNET_ONLY', 'rate locks are testnet-only: a forward is a regulated derivative, offered on mainnet only under a licence');
  const net = network(name);
  if (!net.hedgeContract) throw new PappusError('HEDGE_UNAVAILABLE', 'no rate-lock contract is deployed on testnet yet', 503);
  return net;
}

function parseSide(value: unknown): Side {
  if (value === 'buy_usd' || value === 'sell_usd') return value;
  throw new PappusError('INVALID_SIDE', 'side must be "buy_usd" (you will pay in US dollars) or "sell_usd" (you will be paid in US dollars)');
}

function parseCurrency(value: unknown): string {
  const code = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (!HEDGE_MARKETS.some((m) => m.currency === code)) {
    throw new PappusError('UNSUPPORTED_CURRENCY', `currency must be one of: ${HEDGE_MARKETS.map((m) => m.currency).join(', ')}`);
  }
  return code;
}

const TENOR_UNITS: Record<string, number> = { m: 60, h: 3600, d: 86_400 };

/** A tenor such as "15m", "12h" or "30d", in seconds, within the contract's policy. */
export function parseTenor(value: unknown): number {
  const m = typeof value === 'string' ? /^(\d{1,5})([mhd])$/.exec(value.trim()) : null;
  if (!m) throw new PappusError('INVALID_TENOR', 'tenor must be a whole number of minutes, hours or days, e.g. "15m", "12h" or "30d"');
  const seconds = Number(m[1]) * TENOR_UNITS[m[2]];
  if (seconds < HEDGE_POLICY.minTenorSec || seconds > HEDGE_POLICY.maxTenorSec) {
    throw new PappusError('INVALID_TENOR', `tenor must be between ${HEDGE_POLICY.minTenorSec / 60} minutes and ${HEDGE_POLICY.maxTenorSec / 86_400} days`);
  }
  return seconds;
}

/** A cap such as 20 or "12.5" (percent of the amount), in basis points. */
export function parseCap(value: unknown): number {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  const m = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(text);
  const bps = m ? Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0') || 0) : NaN;
  if (!(bps >= HEDGE_POLICY.minCapBps && bps <= HEDGE_POLICY.maxCapBps)) {
    throw new PappusError('INVALID_CAP', `capPercent must be between ${HEDGE_POLICY.minCapBps / 100} and ${HEDGE_POLICY.maxCapBps / 100}, with at most two decimals`);
  }
  return bps;
}

function parseAmount(value: unknown, currency: string): bigint {
  const market = HEDGE_MARKETS.find((m) => m.currency === currency)!;
  const amount = toStroops(typeof value === 'number' ? String(value) : (value as string), 'amount');
  if (amount < toStroops(market.minAmount) || amount > toStroops(market.maxAmount)) {
    throw new PappusError('INVALID_AMOUNT', `amount must be between ${market.minAmount} and ${market.maxAmount} USDC for ${currency} on testnet`);
  }
  return amount;
}

function parseAccount(value: unknown, field = 'account'): string {
  if (typeof value !== 'string' || !StrKey.isValidEd25519PublicKey(value)) {
    throw new PappusError('INVALID_ACCOUNT', `${field} must be a G... Stellar account`);
  }
  return value;
}

/** "hg_12" or "12" to the contract's id. */
function parseId(value: string): bigint {
  const m = /^(?:hg_)?([1-9]\d{0,18})$/.exec(value);
  if (!m) throw new PappusError('HEDGE_NOT_FOUND', `no hedge ${value.slice(0, 40)}`, 404);
  return BigInt(m[1]);
}

// --- Contract errors ----------------------------------------------------------------

const CONTRACT_ERRORS: Record<number, [string, string, number]> = {
  1: ['UNSUPPORTED_CURRENCY', 'the pool has no market for this currency', 400],
  2: ['MARKET_CLOSED', 'the pool is not taking new hedges in this currency right now', 409],
  3: ['INVALID_AMOUNT', 'the amount is outside the market limits', 400],
  4: ['INVALID_TENOR', 'the tenor is outside the pool limits', 400],
  5: ['INVALID_CAP', 'the cap is outside the pool limits', 400],
  6: ['NO_REFERENCE', 'the oracle has no price for this currency', 503],
  7: ['PRICE_STALE', 'the oracle price is too old to lock a rate; try again in a few minutes', 503],
  8: ['RATE_MOVED', 'the rate moved past your limit since the quote; get a new quote', 409],
  9: ['POOL_EXHAUSTED', 'the pool has too little free liquidity for this hedge; try a smaller amount or cap', 409],
  10: ['HEDGE_NOT_FOUND', 'no such hedge', 404],
  11: ['HEDGE_CLOSED', 'the hedge is already settled or voided', 409],
  12: ['HEDGE_NOT_MATURED', 'the hedge has not matured yet', 409],
  13: ['FIXING_PENDING', 'the oracle publishes the fixing within five minutes of maturity; try again shortly', 409],
  14: ['HEDGE_UNAVAILABLE', 'the pool is misconfigured; try again later', 503],
  15: ['HEDGE_UNAVAILABLE', 'the pool is misconfigured; try again later', 503],
  16: ['POOL_EXHAUSTED', 'the pool has too little free liquidity', 409],
  17: ['RATE_OUT_OF_RANGE', 'the rate for this tenor would not be positive; choose a shorter tenor', 422],
  18: ['NOTHING_TO_CLAIM', 'nothing is held for this account', 409],
};

/** A contract panic from a simulation, as the API error it means. */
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
    return new PappusError('INSUFFICIENT_BALANCE', 'the account needs a USDC trustline and enough USDC for the margin', 422);
  }
  return error;
}

async function read(net: NetworkConfig, method: string, args: xdr.ScVal[] = []): Promise<unknown> {
  try {
    return await chain.read(net, net.hedgeContract!, method, args);
  } catch (error) {
    throw contractError(error);
  }
}

// --- Views --------------------------------------------------------------------------

/** A rate (14 decimals) as a decimal string with trailing zeros trimmed. */
export function formatRate(rate: bigint): string {
  return fromUnits(rate, RATE_DECIMALS).replace(/\.?0+$/, '');
}

const iso = (seconds: bigint | number) => new Date(Number(seconds) * 1000).toISOString();
const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const enumVal = (variant: string) => xdr.ScVal.scvVec([sym(variant)]);
const variant = (v: unknown) => (Array.isArray(v) ? String(v[0]) : String(v));

interface RawHedge {
  id: bigint;
  owner: string;
  currency: string;
  side: unknown;
  notional: bigint;
  spot: bigint;
  rate: bigint;
  margin: bigint;
  opened_at: bigint;
  maturity: bigint;
  status: unknown;
  fixing: bigint;
  fixed_at?: bigint;
  payout: bigint;
}

/**
 * What settles if the rate at maturity is above or below the locked rate. A rate 10%
 * higher (+10%) is 10% more units of the currency per dollar: a weaker currency.
 */
export function scenarios(side: Side, notional: bigint, rate: bigint, margin: bigint) {
  return [20, 10, 5, -5, -10, -20].map((pct) => {
    const fixing = (rate * BigInt(100 + pct)) / 100n;
    return { rateMove: `${pct > 0 ? '+' : ''}${pct}%`, fixing: formatRate(fixing), payout: fromStroops(settlement(side, notional, rate, fixing, margin)) };
  });
}

export function hedgeView(net: NetworkConfig, h: RawHedge, spot: bigint | null) {
  const side = SIDE_OF[variant(h.side)];
  const status = variant(h.status);
  const now = chain.now();
  const matured = Number(h.maturity) <= now;
  const mark = status === 'Open' && spot ? settlement(side, h.notional, h.rate, spot, h.margin) : null;
  return {
    id: `hg_${h.id}`,
    network: net.name,
    contract: net.hedgeContract,
    owner: h.owner,
    currency: h.currency,
    currencyName: CURRENCY_NAMES[h.currency] ?? h.currency,
    side,
    amount: fromStroops(h.notional),
    spot: formatRate(h.spot),
    rate: formatRate(h.rate),
    margin: fromStroops(h.margin),
    openedAt: iso(h.opened_at),
    maturesAt: iso(h.maturity),
    settleBy: iso(Number(h.maturity) + SETTLE_WINDOW_SEC),
    status: status === 'Open' ? (matured ? 'matured' : 'open') : status === 'Settled' ? 'settled' : 'voided',
    fixing: status === 'Settled' ? formatRate(h.fixing) : null,
    fixedAt: status === 'Settled' && h.fixed_at ? iso(h.fixed_at) : null,
    payout: status === 'Open' ? null : fromStroops(h.payout),
    received: status === 'Open' ? null : fromStroops(h.margin + h.payout),
    mark: mark === null ? null : { rate: formatRate(spot!), payout: fromStroops(mark) },
  };
}

// --- Oracle -------------------------------------------------------------------------

const spotCache = new Map<string, { at: number; value: { rate: bigint; at: number } | null }>();

/** The oracle's latest rate for a currency, cached for 30 s. */
async function spotOf(net: NetworkConfig, currency: string): Promise<{ rate: bigint; at: number } | null> {
  const key = `${net.name}:${currency}`;
  const hit = spotCache.get(key);
  if (hit && Date.now() - hit.at < 30_000) return hit.value;
  const record = (await chain
    .read(net, net.oracles.fx, 'lastprice', [xdr.ScVal.scvVec([sym('Other'), sym(currency)])])
    .catch(() => null)) as { price: bigint; timestamp: bigint } | null;
  const value = record && record.price > 0n ? { rate: toRate(record.price), at: Number(record.timestamp) } : null;
  spotCache.set(key, { at: Date.now(), value });
  return value;
}

// --- API ----------------------------------------------------------------------------

const STANDARD_TENORS = [
  ['1 week', 7 * 86_400],
  ['1 month', 30 * 86_400],
  ['3 months', 90 * 86_400],
] as const;

interface RawMarket {
  carry_bps: number;
  spread_bps: number;
  min_notional: bigint;
  max_notional: bigint;
  active: boolean;
}

export async function hedgeMarkets(query: { network?: unknown }) {
  const net = hedgeNetwork(query.network);
  const pool = (await read(net, 'pool')) as { free: bigint; reserved: bigint; collateral: bigint; owed?: bigint };
  const markets = await Promise.all(
    HEDGE_MARKETS.map(async (listed) => {
      // The operator can change a market on-chain: show the contract's terms, not the deploy-time list.
      const onChain = (await read(net, 'market', [sym(listed.currency)]).catch(() => null)) as RawMarket | null;
      const m = onChain
        ? { carryBps: Number(onChain.carry_bps), spreadBps: Number(onChain.spread_bps), minAmount: fromStroops(onChain.min_notional), maxAmount: fromStroops(onChain.max_notional), active: onChain.active }
        : { carryBps: listed.carryBps, spreadBps: listed.spreadBps, minAmount: listed.minAmount, maxAmount: listed.maxAmount, active: false };
      const spot = await spotOf(net, listed.currency);
      return {
        currency: listed.currency,
        name: listed.name,
        active: m.active,
        spot: spot ? formatRate(spot.rate) : null,
        spotAt: spot ? iso(spot.at) : null,
        carryPercent: (m.carryBps / 100).toString(),
        spreadPercent: (m.spreadBps / 100).toString(),
        minAmount: m.minAmount,
        maxAmount: m.maxAmount,
        forwards: spot
          ? STANDARD_TENORS.map(([label, sec]) => {
              const forward = forwardRate(spot.rate, m.carryBps, sec);
              return {
                tenor: label,
                forward: formatRate(forward),
                buyUsd: formatRate(lockedRate(forward, 'buy_usd', m.spreadBps)),
                sellUsd: formatRate(lockedRate(forward, 'sell_usd', m.spreadBps)),
              };
            })
          : [],
      };
    }),
  );
  return {
    network: net.name,
    contract: net.hedgeContract,
    settlementAsset: { code: 'USDC', contract: tokenContract(net, 'USDC') },
    oracle: { contract: net.oracles.fx, name: 'Reflector FX', resolutionSec: 300 },
    pool: { available: fromStroops(pool.free), reserved: fromStroops(pool.reserved), collateral: fromStroops(pool.collateral), heldForOwners: fromStroops(pool.owed ?? 0n) },
    limits: {
      minTenor: `${HEDGE_POLICY.minTenorSec / 60}m`,
      maxTenor: `${HEDGE_POLICY.maxTenorSec / 86_400}d`,
      minCapPercent: String(HEDGE_POLICY.minCapBps / 100),
      maxCapPercent: String(HEDGE_POLICY.maxCapBps / 100),
      settleWithinHours: SETTLE_WINDOW_SEC / 3600,
    },
    markets,
  };
}

interface Terms {
  net: NetworkConfig;
  currency: string;
  side: Side;
  amount: bigint;
  tenor: number;
  tenorText: string;
  capBps: number;
}

function parseTerms(input: Record<string, unknown>): Terms {
  const net = hedgeNetwork(input.network);
  const currency = parseCurrency(input.currency);
  return {
    net,
    currency,
    side: parseSide(input.side),
    amount: parseAmount(input.amount, currency),
    tenor: parseTenor(input.tenor),
    tenorText: String(input.tenor).trim(),
    capBps: parseCap(input.capPercent),
  };
}

const termArgs = (t: Terms) => [
  sym(t.currency),
  enumVal(SIDES[t.side]),
  nativeToScVal(t.amount, { type: 'i128' }),
  nativeToScVal(t.tenor, { type: 'u64' }),
  nativeToScVal(t.capBps, { type: 'u32' }),
];

async function quoteTerms(t: Terms) {
  const q = (await read(t.net, 'quote', termArgs(t))) as { spot: bigint; spot_at: bigint; forward: bigint; rate: bigint; margin: bigint; maturity: bigint };
  return {
    raw: q,
    view: {
      network: t.net.name,
      contract: t.net.hedgeContract,
      currency: t.currency,
      currencyName: CURRENCY_NAMES[t.currency],
      side: t.side,
      amount: fromStroops(t.amount),
      tenor: t.tenorText,
      capPercent: String(t.capBps / 100),
      spot: formatRate(q.spot),
      spotAt: iso(q.spot_at),
      forward: formatRate(q.forward),
      rate: formatRate(q.rate),
      margin: fromStroops(q.margin),
      maxPayout: fromStroops(q.margin),
      maturesAt: iso(q.maturity),
      settleBy: iso(Number(q.maturity) + SETTLE_WINDOW_SEC),
      scenarios: scenarios(t.side, t.amount, q.rate, q.margin),
    },
  };
}

export async function quoteHedge(input: Record<string, unknown>) {
  return (await quoteTerms(parseTerms(input))).view;
}

/** Slippage the business accepts between the quote and the signature, in basis points. */
function parseSlippage(value: unknown): number {
  if (value === undefined || value === null) return 50;
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  const m = /^(\d)(?:\.(\d{1,2}))?$/.exec(text);
  const bps = m ? Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0') || 0) : NaN;
  if (!(bps >= 0 && bps <= 300)) throw new PappusError('TOLERANCE_TOO_HIGH', 'maxSlippagePercent must be between 0 and 3, with at most two decimals');
  return bps;
}

export async function buildHedge(input: Record<string, unknown>) {
  const t = parseTerms(input);
  const account = parseAccount(input.account);
  const slippageBps = parseSlippage(input.maxSlippagePercent);
  const { raw, view } = await quoteTerms(t);
  const room = (raw.rate * BigInt(slippageBps)) / BPS;
  const limit = t.side === 'buy_usd' ? raw.rate + room : raw.rate - room;

  const balance = (await chain
    .read(t.net, tokenContract(t.net, 'USDC'), 'balance', [new Address(account).toScVal()])
    .catch(() => 0n)) as bigint;
  if (balance < raw.margin) {
    throw new PappusError(
      'INSUFFICIENT_BALANCE',
      `the margin is ${fromStroops(raw.margin)} USDC and ${account.slice(0, 6)}… holds ${fromStroops(balance)} test USDC; get test USDC from POST /v1/faucet (Get test money in the app) or faucet.circle.com`,
      422,
    );
  }

  let tx;
  try {
    tx = await chain.prepare(t.net, account, t.net.hedgeContract!, 'open', [
      new Address(account).toScVal(),
      ...termArgs(t),
      nativeToScVal(limit, { type: 'i128' }),
    ]);
  } catch (error) {
    throw contractError(error);
  }
  return {
    ...view,
    account,
    limit: formatRate(limit),
    xdr: tx.toXDR(),
    networkPassphrase: t.net.passphrase,
    submit: 'Sign the transaction in the wallet, then POST it to /v1/transactions',
  };
}

export async function getHedge(id: string, query: { network?: unknown }) {
  const net = hedgeNetwork(query.network);
  const h = (await read(net, 'hedge', [nativeToScVal(parseId(id), { type: 'u64' })])) as RawHedge | null;
  if (!h) throw new PappusError('HEDGE_NOT_FOUND', `no hedge ${id.slice(0, 40)}`, 404);
  const spot = variant(h.status) === 'Open' ? ((await spotOf(net, h.currency))?.rate ?? null) : null;
  return hedgeView(net, h, spot);
}

export async function listHedges(query: { network?: unknown; account?: unknown }) {
  const net = hedgeNetwork(query.network);
  const account = parseAccount(query.account);
  const raw = (await read(net, 'hedges_of', [new Address(account).toScVal()])) as RawHedge[];
  const open = [...new Set(raw.filter((h) => variant(h.status) === 'Open').map((h) => h.currency))];
  const spots = new Map(await Promise.all(open.map(async (c) => [c, (await spotOf(net, c))?.rate ?? null] as const)));
  const held = (await read(net, 'claimable', [new Address(account).toScVal()]).catch(() => 0n)) as bigint;
  return { network: net.name, account, claimable: fromStroops(held ?? 0n), hedges: raw.map((h) => hedgeView(net, h, spots.get(h.currency) ?? null)) };
}

/** Build the `claim` that sends an account what a settlement couldn't deliver (say, while it had no trustline). */
export async function buildClaim(input: Record<string, unknown>) {
  const net = hedgeNetwork(input.network);
  const account = parseAccount(input.account);
  const held = (await read(net, 'claimable', [new Address(account).toScVal()])) as bigint;
  if (!held || held <= 0n) throw new PappusError('NOTHING_TO_CLAIM', 'nothing is held for this account', 409);
  let tx;
  try {
    tx = await chain.prepare(net, account, net.hedgeContract!, 'claim', [new Address(account).toScVal()]);
  } catch (error) {
    throw contractError(error);
  }
  return {
    network: net.name,
    account,
    amount: fromStroops(held),
    xdr: tx.toXDR(),
    networkPassphrase: net.passphrase,
    submit: 'Sign the transaction in the wallet, then POST it to /v1/transactions',
  };
}

// --- Keeper -------------------------------------------------------------------------

/** Lowest hedge id that may still be open; ids below it are settled or voided. */
let keeperCursor = 1n;
/** Hedges whose settlement failed on chain: retried after 2, 4, 8… minutes, at most hourly. */
const keeperBackoff = new Map<bigint, { failures: number; nextAt: number }>();

/**
 * Settles every matured hedge with the operator's key, as soon as its fixing is
 * published. Settlement is permissionless and pays only the hedge's owner, so this
 * never moves anyone's money anywhere it wasn't already going.
 */
export async function settleMatured(now = chain.now()): Promise<string[]> {
  const net = network('testnet');
  if (!net.hedgeContract || !process.env.PAPPUS_RELAYER_SECRET) return [];
  const count = BigInt((await read(net, 'count')) as bigint | number);
  const settled: string[] = [];
  let stillOpenBelow = true;
  for (let id = keeperCursor; id <= count; id++) {
    const h = (await read(net, 'hedge', [nativeToScVal(id, { type: 'u64' })])) as RawHedge | null;
    const open = !!h && variant(h.status) === 'Open';
    if (!open && stillOpenBelow && id === keeperCursor) keeperCursor = id + 1n;
    if (!open) continue;
    stillOpenBelow = false;
    if (Number(h!.maturity) > now) continue;
    const wait = keeperBackoff.get(id);
    if (wait && now < wait.nextAt) continue;
    try {
      const payer = relayer(net);
      const tx = await chain.prepare(net, payer.publicKey(), net.hedgeContract, 'settle', [nativeToScVal(id, { type: 'u64' })]);
      await chain.submit(net, tx, payer);
      keeperBackoff.delete(id);
      settled.push(`hg_${id}`);
    } catch (error) {
      const e = contractError(error);
      if (e instanceof PappusError && (e.code === 'FIXING_PENDING' || e.code === 'HEDGE_CLOSED')) continue;
      const failures = (keeperBackoff.get(id)?.failures ?? 0) + 1;
      keeperBackoff.set(id, { failures, nextAt: now + Math.min(60 * 2 ** failures, 3600) });
      console.error(JSON.stringify({ level: 'warn', msg: 'keeper could not settle', hedge: `hg_${id}`, error: String((e as Error)?.message ?? e) }));
    }
  }
  if (settled.length) console.log(JSON.stringify({ level: 'info', msg: 'keeper settled', hedges: settled }));
  return settled;
}

export async function buildSettle(id: string, input: Record<string, unknown>) {
  const net = hedgeNetwork(input.network);
  const account = parseAccount(input.account);
  const hedgeId = parseId(id);
  const h = (await read(net, 'hedge', [nativeToScVal(hedgeId, { type: 'u64' })])) as RawHedge | null;
  if (!h) throw new PappusError('HEDGE_NOT_FOUND', `no hedge ${id.slice(0, 40)}`, 404);
  if (variant(h.status) !== 'Open') throw new PappusError('HEDGE_CLOSED', 'the hedge is already settled', 409);
  if (Number(h.maturity) > chain.now()) {
    throw new PappusError('HEDGE_NOT_MATURED', `the hedge matures at ${iso(h.maturity)}`, 409);
  }
  let tx;
  try {
    tx = await chain.prepare(net, account, net.hedgeContract!, 'settle', [nativeToScVal(hedgeId, { type: 'u64' })]);
  } catch (error) {
    throw contractError(error);
  }
  return {
    id: `hg_${hedgeId}`,
    network: net.name,
    account,
    xdr: tx.toXDR(),
    networkPassphrase: net.passphrase,
    submit: 'Sign the transaction in the wallet, then POST it to /v1/transactions',
  };
}
