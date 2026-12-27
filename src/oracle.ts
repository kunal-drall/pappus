import { Address, xdr } from '@stellar/stellar-sdk';
import type { NetworkConfig, NetworkName, PairLimits, Policy, Stablecoin } from './config.ts';
import { DEFAULT_POLICY, MARKET_WINDOW, network } from './config.ts';
import {
  GuardError,
  computeReference,
  limitsFor,
  median,
  rateFromPrices,
  type FeedKind,
  type FeedReading,
  type OracleAsset,
  type Reference,
} from './guard.ts';
import { SimulationError, simulateRead } from './soroban.ts';

/** One price source for a pair; a `null` asset is the oracle's base (USD, or USDC for the DEX oracle). */
export interface FeedSpec {
  name: 'fiat' | 'market' | 'dex';
  kind: FeedKind;
  oracle: string;
  from: OracleAsset;
  to: OracleAsset;
  /** Take the median of this many recent price records instead of the latest price. */
  records?: number;
  /** Network the oracle lives on, when it isn't the pair's own (simulated coins read mainnet rates). */
  network?: NetworkName;
}

/**
 * The feeds the guard uses for a pair:
 *  - fiat (official): the exchange rate between the currencies the coins track
 *  - market: what the two coins trade at across exchanges (Reflector CEX/DEX oracle)
 *  - dex (market): what they trade at on the Stellar DEX, as the median of the last
 *    hour of prices (Reflector's Stellar DEX oracle, quoted in USDC)
 * The reference is the market rate, bounded by the official rate.
 */
export function feedsFor(net: NetworkConfig, from: Stablecoin, to: Stablecoin): FeedSpec[] {
  const fiatSymbol = (s: string) => (s === net.oracleBase ? null : s);
  const feeds: FeedSpec[] = [];
  if (from.fiat !== to.fiat) {
    const fxNetwork = from.fxNetwork ?? to.fxNetwork;
    if (fxNetwork && fxNetwork !== net.name) {
      const source = network(fxNetwork);
      feeds.push({ name: 'fiat', kind: 'official', oracle: source.oracles.fx, from: fiatSymbol(from.fiat), to: fiatSymbol(to.fiat), network: fxNetwork });
    } else {
      feeds.push({ name: 'fiat', kind: 'official', oracle: net.oracles.fx, from: fiatSymbol(from.fiat), to: fiatSymbol(to.fiat) });
    }
  }
  if (from.market && to.market) {
    feeds.push({ name: 'market', kind: 'market', oracle: net.oracles.market, from: from.market, to: to.market });
  }
  // The DEX oracle's base is USDC, so it prices pairs between USDC and a coin it lists.
  const dexAsset = (c: Stablecoin): OracleAsset | undefined => (c.code === 'USDC' ? null : c.dex ? { stellar: c.dex } : undefined);
  const [dexFrom, dexTo] = [dexAsset(from), dexAsset(to)];
  if (net.oracles.dex && dexFrom !== undefined && dexTo !== undefined && (dexFrom === null || dexTo === null)) {
    feeds.push({ name: 'dex', kind: 'market', oracle: net.oracles.dex, from: dexFrom, to: dexTo, records: MARKET_WINDOW });
  }
  return feeds;
}

/** The guard limits for a pair: the stricter of the two coins' own limits, else the policy's. */
export function pairLimits(policy: Policy, from: Stablecoin, to: Stablecoin): PairLimits {
  const pick = (key: keyof PairLimits) => {
    const values = [from.limits?.[key], to.limits?.[key]].filter((v): v is number => v !== undefined);
    return values.length ? Math.min(...values) : undefined;
  };
  return limitsFor(policy, { maxBasisBps: pick('maxBasisBps'), maxJumpBps: pick('maxJumpBps') });
}

const sep40Asset = (asset: string | { stellar: string }) =>
  typeof asset === 'string'
    ? xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Other'), xdr.ScVal.scvSymbol(asset)])
    : xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Stellar'), new Address(asset.stellar).toScVal()]);

const decimalsCache = new Map<string, number>();

async function oracleDecimals(net: NetworkConfig, oracle: string): Promise<number> {
  const key = `${net.name}:${oracle}`;
  const cached = decimalsCache.get(key);
  if (cached !== undefined) return cached;
  const decimals = Number(await simulateRead(net, oracle, 'decimals'));
  decimalsCache.set(key, decimals);
  return decimals;
}

const assetName = (asset: OracleAsset) => (asset === null ? 'base' : typeof asset === 'string' ? asset : asset.stellar);

/** Latest price records for an asset, newest first; the base asset is a constant 1 with no timestamp. */
async function priceRecords(
  net: NetworkConfig,
  oracle: string,
  asset: OracleAsset,
  records: number,
): Promise<Array<{ price: bigint; timestamp: number | null }>> {
  if (asset === null) {
    return [{ price: 10n ** BigInt(await oracleDecimals(net, oracle)), timestamp: null }];
  }
  if (records <= 1) {
    const result = (await simulateRead(net, oracle, 'lastprice', [sep40Asset(asset)])) as
      | { price: bigint; timestamp: bigint }
      | null
      | undefined;
    if (!result) throw new Error(`oracle has no price for ${assetName(asset)}`);
    return [{ price: BigInt(result.price), timestamp: Number(result.timestamp) }];
  }
  const result = (await simulateRead(net, oracle, 'prices', [sep40Asset(asset), xdr.ScVal.scvU32(records)])) as
    | Array<{ price: bigint; timestamp: bigint }>
    | null
    | undefined;
  if (!result || result.length === 0) throw new Error(`oracle has no recent prices for ${assetName(asset)}`);
  return result
    .map((r) => ({ price: BigInt(r.price), timestamp: Number(r.timestamp) }))
    .sort((a, b) => b.timestamp - a.timestamp);
}

/**
 * Read one feed. A windowed feed's rate is the median of the per-record rates and its
 * `spot` is the newest record's; records of the two assets are paired newest first.
 */
export async function readFeed(pairNet: NetworkConfig, spec: FeedSpec): Promise<FeedReading> {
  const reading: FeedReading = { ...spec, rate: null, timestamp: null };
  const net = spec.network ? network(spec.network) : pairNet;
  const window = spec.records ?? 1;
  try {
    const [from, to] = await Promise.all([
      priceRecords(net, spec.oracle, spec.from, window),
      priceRecords(net, spec.oracle, spec.to, window),
    ]);
    const n = Math.max(from.length, to.length);
    const rates: bigint[] = [];
    for (let i = 0; i < n; i++) {
      const f = from[Math.min(i, from.length - 1)];
      const t = to[Math.min(i, to.length - 1)];
      rates.push(rateFromPrices(f.price, t.price));
    }
    const stamps = [from[0].timestamp, to[0].timestamp].filter((t): t is number => t !== null);
    reading.rate = window > 1 ? median(rates) : rates[0];
    if (window > 1) {
      reading.spot = rates[0];
      reading.records = rates.length;
    }
    reading.timestamp = stamps.length ? Math.min(...stamps) : null;
  } catch (error) {
    reading.error = error instanceof Error ? error.message : String(error);
  }
  return reading;
}

export interface ReferenceResult {
  /** Where the reference came from: the deployed guard contract, or the same rule run here. */
  source: 'contract' | 'off-chain';
  contract: string | null;
  policy: Policy;
  limits: PairLimits;
  reference: Reference | null;
  error: { code: string; message: string } | null;
  feeds: FeedReading[];
}

const CONTRACT_ERRORS: Record<number, string> = {
  1: 'PAIR_NOT_FOUND',
  2: 'NOT_ENOUGH_FRESH_FEEDS',
  3: 'SPREAD_TOO_WIDE',
  4: 'TOLERANCE_TOO_HIGH',
  5: 'INVALID_AMOUNT',
  8: 'BASIS_TOO_WIDE',
  9: 'MARKET_MOVING',
};

const policyCache = new Map<string, { policy: Policy; at: number }>();

/** The guard contract's policy (cached for a minute), or the default. */
export async function policyFor(net: NetworkConfig): Promise<Policy> {
  if (!net.guardContract) return DEFAULT_POLICY;
  const key = `${net.name}:${net.guardContract}`;
  const cached = policyCache.get(key);
  if (cached && Date.now() - cached.at < 60_000) return cached.policy;
  const raw = (await simulateRead(net, net.guardContract, 'policy')) as Record<string, bigint | number>;
  const policy: Policy = {
    maxAgeSec: Number(raw.max_age),
    maxSpreadBps: Number(raw.max_spread_bps),
    minFeeds: Number(raw.min_feeds),
    maxToleranceBps: Number(raw.max_tolerance_bps),
  };
  policyCache.set(key, { policy, at: Date.now() });
  return policy;
}

export async function getReference(net: NetworkConfig, from: Stablecoin, to: Stablecoin): Promise<ReferenceResult> {
  const specs = feedsFor(net, from, to);
  const [feeds, policy] = await Promise.all([
    Promise.all(specs.map((spec) => readFeed(net, spec))),
    policyFor(net),
  ]);
  // The deployed guard knows the real stablecoin pairs; simulator test assets use the same rules off-chain.
  const contract = from.simulated || to.simulated ? null : net.guardContract;
  const limits = pairLimits(policy, from, to);
  const result: ReferenceResult = {
    source: contract ? 'contract' : 'off-chain',
    contract,
    policy,
    limits,
    reference: null,
    error: null,
    feeds,
  };

  if (contract) {
    try {
      const raw = (await simulateRead(net, contract, 'reference', [
        xdr.ScVal.scvSymbol(from.code),
        xdr.ScVal.scvSymbol(to.code),
      ])) as Record<string, bigint | number>;
      const optional = (v: bigint | number | null | undefined) => (v === undefined || v === null ? null : BigInt(v));
      result.reference = {
        rate: BigInt(raw.rate),
        feedsUsed: Number(raw.feeds_used),
        spreadBps: Number(raw.spread_bps),
        oldestTimestamp: Number(raw.oldest_timestamp),
        marketRate: optional(raw.market_rate),
        officialRate: optional(raw.official_rate),
        basisBps: raw.basis_bps === undefined || raw.basis_bps === null ? null : Number(raw.basis_bps),
        jumpBps: raw.jump_bps === undefined || raw.jump_bps === null ? null : Number(raw.jump_bps),
      };
    } catch (error) {
      if (error instanceof SimulationError && error.contractError !== null) {
        const code = CONTRACT_ERRORS[error.contractError] ?? `CONTRACT_ERROR_${error.contractError}`;
        result.error = { code, message: `guard contract refused: ${code}` };
      } else {
        throw error;
      }
    }
    return result;
  }

  try {
    // Pairs with fewer independent sources than the policy wants (local-currency
    // coins have only the fiat feed) use what they have; `feedsUsed` says so.
    const effective = { ...policy, minFeeds: Math.min(policy.minFeeds, specs.length) };
    result.policy = effective;
    result.reference = computeReference(feeds, effective, Math.floor(Date.now() / 1000), limits);
  } catch (error) {
    if (!(error instanceof GuardError)) throw error;
    result.error = { code: error.code, message: error.message };
  }
  return result;
}
