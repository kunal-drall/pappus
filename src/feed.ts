// The Treasury coin's price. A business can hold a tokenized Treasury fund such as Ondo's USDY
// instead of idle dollars, and sell it when it pays a supplier. The FX Pool that buys it needs a
// price no older than a few minutes, and the record one step before it. RedStone's USDY/USD feed
// on Stellar publishes on a 0.5% move or every 12 hours, so the FX Feed (contracts/fx-feed)
// re-publishes its record on the pool's 5-minute grid, and stops once the record is older than
// the heartbeat plus a margin.
//
// RedStone has no USDY feed on testnet. On testnet the keeper (mirrorTreasuryPrice) copies each
// new mainnet record into the feed, with RedStone's own timestamp. The feed refuses a record
// that isn't newer than the last, or that moves the price more than its step limit, so the
// relayer can't set an arbitrary price. On mainnet the same contract reads RedStone's feed
// directly (Source::Oracle), with nothing pushed.
//
//   GET /v1/treasury     the coin, RedStone's latest mainnet record, what the feed publishes now,
//                        and the pool that buys and sells the coin

import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { network, treasuryCoin, TREASURY_COIN, type NetworkConfig } from './config.ts';
import { PappusError } from './errors.ts';
import { relayer, testnet } from './account.ts';
import { prepareContractCall, signAndSubmit, simulateRead } from './soroban.ts';

/** RedStone's USDY/USD feed on Stellar mainnet, from its relayer manifest (redstone-oracles-monorepo). */
export const REDSTONE_USDY = {
  /** RedStone's SEP-40 contract on Stellar mainnet. */
  contract: 'CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF',
  /** USDY's Stellar asset contract on mainnet: the asset RedStone's SEP-40 contract names. */
  asset: 'CB3YA656OYIHU57657I5KGSBRHE5I3OZU4VFC22PYAOANFZHEWNYGAGP',
  /** USDY on Stellar mainnet (Ondo's bridge docs). */
  code: 'USDY',
  issuer: 'GAJMPX5NBOG6TQFPQGRABJEEB2YE7RFRLUKJDZAZGAD5GFX4J7TADAZ6',
  /** It publishes at least this often, and on a move of more than `deviationPercent`. */
  heartbeatSec: 43_200,
  deviationPercent: '0.5',
};

/** The FX Feed's decimals: the same as Reflector's FX feed. */
export const FEED_DECIMALS = 14;

/** A price record. */
export interface PriceRecord {
  price: bigint;
  timestamp: number;
}

/** Chain access, replaceable in tests. */
export const chain = {
  read: simulateRead,
  prepare: prepareContractCall,
  submit: signAndSubmit,
  now: () => Math.floor(Date.now() / 1000),
};

/** `price` with `from` decimals expressed with `to` decimals, rounded down, as the contract does. */
export function scale(price: bigint, from: number, to: number): bigint {
  return to >= from ? price * 10n ** BigInt(to - from) : price / 10n ** BigInt(from - to);
}

/** A price with `decimals` decimals as a decimal string, trailing zeros trimmed. */
export function formatPrice(price: bigint, decimals = FEED_DECIMALS): string {
  const one = 10n ** BigInt(decimals);
  const frac = (price % one).toString().padStart(decimals, '0').replace(/0+$/, '');
  return frac ? `${price / one}.${frac}` : `${price / one}`;
}

const iso = (t: number) => new Date(t * 1000).toISOString();
const record = (r: unknown): PriceRecord | null => {
  const v = r as { price?: bigint; timestamp?: bigint } | null;
  return v && v.price !== undefined && v.timestamp !== undefined ? { price: BigInt(v.price), timestamp: Number(v.timestamp) } : null;
};

/** One read, tried again once if the RPC node drops it. */
async function read(net: NetworkConfig, contract: string, method: string, args: xdr.ScVal[] = []): Promise<unknown> {
  try {
    return await chain.read(net, contract, method, args);
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 300));
    return chain.read(net, contract, method, args);
  }
}

/** RedStone's latest USDY/USD record on Stellar mainnet, in the feed's decimals. */
export async function redstoneUsdy(): Promise<PriceRecord & { sourceDecimals: number }> {
  const net = network('mainnet');
  const asset = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Stellar'), new Address(REDSTONE_USDY.asset).toScVal()]);
  const [decimals, last] = await Promise.all([read(net, REDSTONE_USDY.contract, 'decimals'), read(net, REDSTONE_USDY.contract, 'lastprice', [asset])]);
  const r = record(last);
  if (!r) throw new PappusError('NO_REFERENCE', 'RedStone has no USDY/USD record on Stellar mainnet right now', 503);
  return { price: scale(r.price, Number(decimals), FEED_DECIMALS), timestamp: r.timestamp, sourceDecimals: Number(decimals) };
}

const symbol = () => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Other'), xdr.ScVal.scvSymbol(TREASURY_COIN.symbol)]);

/** What the feed holds and publishes now. */
export async function feedState(net: NetworkConfig, feed: string) {
  const [source, last, config] = await Promise.all([
    read(net, feed, 'source_price').then(record),
    read(net, feed, 'lastprice', [symbol()]).then(record),
    read(net, feed, 'config') as Promise<{ max_age: bigint; max_step_bps: number }>,
  ]);
  return { source, last, maxAgeSec: Number(config.max_age), maxStepBps: Number(config.max_step_bps) };
}

// --- The keeper ---------------------------------------------------------------------------------------

let backoff = { failures: 0, nextAt: 0 };

/**
 * Copies RedStone's latest mainnet USDY record into the testnet feed, if it's newer than the one
 * the feed holds. Returns the transaction hash, or null when there was nothing to copy.
 */
export async function mirrorTreasuryPrice(now = chain.now()): Promise<string | null> {
  const net = network('testnet');
  const coin = treasuryCoin(net);
  if (!coin?.oracle || !process.env.PAPPUS_RELAYER_SECRET || now < backoff.nextAt) return null;
  try {
    const [source, held] = await Promise.all([redstoneUsdy(), read(net, coin.oracle, 'source_price').then(record)]);
    if (held && source.timestamp <= held.timestamp) return null;
    const payer = relayer(net);
    const tx = await chain.prepare(net, payer.publicKey(), coin.oracle, 'push', [
      nativeToScVal(source.price, { type: 'i128' }),
      nativeToScVal(source.timestamp, { type: 'u64' }),
    ]);
    const { hash } = await chain.submit(net, tx, payer);
    backoff = { failures: 0, nextAt: 0 };
    console.log(JSON.stringify({ level: 'info', msg: 'feed copied RedStone USDY record', price: formatPrice(source.price), publishedAt: iso(source.timestamp), tx: hash }));
    return hash;
  } catch (error) {
    const failures = backoff.failures + 1;
    backoff = { failures, nextAt: now + Math.min(60 * 2 ** failures, 3600) };
    console.error(JSON.stringify({ level: 'warn', msg: 'feed could not copy RedStone USDY record', error: String((error as Error)?.message ?? error) }));
    return null;
  }
}

/** For tests: forget earlier failures. */
export function resetMirror(): void {
  backoff = { failures: 0, nextAt: 0 };
}

// --- API ----------------------------------------------------------------------------------------------

export async function getTreasury(query: { network?: unknown }) {
  const net = testnet(query.network);
  const coin = treasuryCoin(net);
  if (!coin?.oracle) throw new PappusError('SWAP_UNAVAILABLE', 'no Treasury coin is deployed on testnet yet', 503);
  const now = chain.now();
  const [source, feed] = await Promise.all([redstoneUsdy().catch(() => null), feedState(net, coin.oracle)]);
  const status = feed.last ? 'live' : feed.source ? 'stale' : 'empty';
  return {
    network: net.name,
    coin: {
      code: coin.code,
      issuer: coin.issuer,
      name: TREASURY_COIN.name,
      simulated: true,
      // What it stands in for: Ondo's USDY, for eligible holders outside the US.
      standsInFor: { code: REDSTONE_USDY.code, issuer: REDSTONE_USDY.issuer, network: 'mainnet' },
    },
    source: source && {
      name: 'RedStone USDY/USD',
      network: 'mainnet',
      contract: REDSTONE_USDY.contract,
      price: formatPrice(source.price),
      publishedAt: iso(source.timestamp),
      ageSec: now - source.timestamp,
      heartbeatSec: REDSTONE_USDY.heartbeatSec,
      deviationPercent: REDSTONE_USDY.deviationPercent,
    },
    feed: {
      contract: coin.oracle,
      name: 'FX Feed',
      status,
      // The record it holds, copied from RedStone with RedStone's timestamp.
      price: feed.source ? formatPrice(feed.source.price) : null,
      publishedAt: feed.source ? iso(feed.source.timestamp) : null,
      copiedLatest: !!(source && feed.source && feed.source.timestamp === source.timestamp),
      // What the pool reads: that record, stamped with the latest 5-minute grid time.
      gridAt: feed.last ? iso(feed.last.timestamp) : null,
      stopsAt: feed.source ? iso(feed.source.timestamp + feed.maxAgeSec) : null,
      maxAgeSec: feed.maxAgeSec,
      maxStepPercent: (feed.maxStepBps / 100).toString(),
    },
    pool: net.swapPools[coin.code] ?? null,
  };
}
