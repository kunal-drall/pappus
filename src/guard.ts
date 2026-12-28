// Off-chain mirror of contracts/fx-guard. Same integer maths, same rules, so the
// API gives the same answer whether or not a guard contract is deployed.
// test/guard.test.ts checks it against the contract's own test vectors.

import type { PairLimits, Policy } from './config.ts';

export const RATE_SCALE = 10n ** 14n;
export const BPS = 10_000n;

/**
 * What a feed measures. `official`: the exchange rate between the currencies the
 * coins track. `market`: what the coins themselves trade at. The reference is the
 * market rate, bounded by the official one.
 */
export type FeedKind = 'official' | 'market';

/** An asset as a SEP-40 oracle names it: its base (null), a ticker, or a Stellar asset contract. */
export type OracleAsset = null | string | { stellar: string };

/** One oracle reading turned into a rate (units of `to` per unit of `from`). */
export interface FeedReading {
  name: string;
  kind: FeedKind;
  oracle: string;
  from: OracleAsset;
  to: OracleAsset;
  /** The rate the guard uses: the latest price, or the median of the last `records` prices. */
  rate: bigint | null;
  /** The latest price, for feeds read over a window. */
  spot?: bigint | null;
  /** How many price records the rate is the median of (1 = latest price only). */
  records?: number;
  timestamp: number | null;
  error?: string;
  /** Network the oracle was read on, when it isn't the pair's own. */
  network?: string;
}

export interface Reference {
  rate: bigint;
  feedsUsed: number;
  /** Disagreement between the feeds the rate came from. */
  spreadBps: number;
  oldestTimestamp: number;
  /** Median of the fresh market feeds, if any. */
  marketRate: bigint | null;
  /** Median of the fresh official feeds, if any. */
  officialRate: bigint | null;
  /** How far the market sits from the official rate (signed), when both exist. */
  basisBps: number | null;
  /** Largest move of a market feed's latest price from its window median. */
  jumpBps: number | null;
}

export class GuardError extends Error {
  readonly code:
    | 'NOT_ENOUGH_FRESH_FEEDS'
    | 'SPREAD_TOO_WIDE'
    | 'TOLERANCE_TOO_HIGH'
    | 'INVALID_AMOUNT'
    | 'BASIS_TOO_WIDE'
    | 'MARKET_MOVING';

  constructor(code: GuardError['code'], message: string) {
    super(message);
    this.name = 'GuardError';
    this.code = code;
  }
}

/** Rate from two prices quoted in the same oracle base. */
export function rateFromPrices(fromPrice: bigint, toPrice: bigint): bigint {
  if (fromPrice <= 0n || toPrice <= 0n) throw new GuardError('INVALID_AMOUNT', 'prices must be positive');
  return (fromPrice * RATE_SCALE) / toPrice;
}

/** Median of a non-empty list; the mean of the middle two for an even count. */
export function median(values: bigint[]): bigint {
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const n = sorted.length;
  return n % 2 === 1 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2n;
}

const abs = (v: bigint) => (v < 0n ? -v : v);

/** Disagreement between rates, in bps of the lowest; 0 for none or one. */
function spreadOf(rates: bigint[]): bigint {
  if (rates.length === 0) return 0n;
  const low = rates.reduce((m, v) => (v < m ? v : m));
  const high = rates.reduce((m, v) => (v > m ? v : m));
  return ((high - low) * BPS) / low;
}

/** Pair limits used when a pair has none of its own: the market may sit as far from the official rate as feeds may disagree. */
export const limitsFor = (policy: Policy, limits?: Partial<PairLimits>): PairLimits => ({
  maxBasisBps: limits?.maxBasisBps ?? policy.maxSpreadBps,
  maxJumpBps: limits?.maxJumpBps ?? policy.maxSpreadBps,
});

/**
 * The guard's reference rate, mirrored from the contract's `compute_reference`:
 *  1. only fresh feeds count, and there must be at least `minFeeds` of them;
 *  2. a market feed whose latest price has jumped more than `maxJumpBps` from its
 *     window median means the market is moving: no answer (MARKET_MOVING);
 *  3. the rate is the median of the market feeds (what the coins trade at), or of the
 *     official feeds when a pair has no market feed; those feeds must agree within
 *     `maxSpreadBps`;
 *  4. when both exist, the market may sit at most `maxBasisBps` from the official
 *     rate (BASIS_TOO_WIDE). This bounds a manipulated or depegged market.
 * A pair with both kinds of feed needs a fresh one of each, and each kind's feeds
 * must agree within `maxSpreadBps`.
 */
export function computeReference(readings: FeedReading[], policy: Policy, nowSec: number, pairLimits?: Partial<PairLimits>): Reference {
  const limits = limitsFor(policy, pairLimits);
  const fresh = readings.filter(
    (r): r is FeedReading & { rate: bigint; timestamp: number } =>
      r.rate !== null && r.rate > 0n && r.timestamp !== null && Math.max(0, nowSec - r.timestamp) <= policy.maxAgeSec,
  );
  if (fresh.length < policy.minFeeds) {
    throw new GuardError(
      'NOT_ENOUGH_FRESH_FEEDS',
      `${fresh.length} of ${readings.length} price feeds are fresh; the policy needs ${policy.minFeeds}`,
    );
  }
  // A pair with both kinds of feed needs a fresh one of each, so the basis bound can't be skipped.
  for (const kind of ['market', 'official'] as const) {
    if (readings.some((r) => r.kind === kind) && !fresh.some((r) => r.kind === kind)) {
      throw new GuardError('NOT_ENOUGH_FRESH_FEEDS', `none of the pair's ${kind} price feeds is fresh`);
    }
  }

  let jump: bigint | null = null;
  for (const r of fresh) {
    if (r.kind !== 'market' || r.spot === undefined || r.spot === null || r.spot <= 0n) continue;
    const j = (abs(r.spot - r.rate) * BPS) / r.rate;
    if (jump === null || j > jump) jump = j;
    if (j > BigInt(limits.maxJumpBps)) {
      throw new GuardError(
        'MARKET_MOVING',
        `the ${r.name} feed's latest price is ${j} bps from its recent median; the pair allows ${limits.maxJumpBps}`,
      );
    }
  }

  const market = fresh.filter((r) => r.kind === 'market').map((r) => r.rate);
  const official = fresh.filter((r) => r.kind === 'official').map((r) => r.rate);
  // Each kind's feeds must agree; the reported spread is that of the feeds the rate comes from.
  const officialSpread = spreadOf(official);
  const spread = market.length > 0 ? spreadOf(market) : officialSpread;
  const widest = spread > officialSpread ? spread : officialSpread;
  if (widest > BigInt(policy.maxSpreadBps)) {
    throw new GuardError(
      'SPREAD_TOO_WIDE',
      `price feeds disagree by ${widest} bps; the policy allows ${policy.maxSpreadBps}`,
    );
  }

  const marketRate = market.length > 0 ? median(market) : null;
  const officialRate = official.length > 0 ? median(official) : null;
  let basis: bigint | null = null;
  if (marketRate !== null && officialRate !== null) {
    basis = ((marketRate - officialRate) * BPS) / officialRate;
    if (abs(basis) > BigInt(limits.maxBasisBps)) {
      throw new GuardError(
        'BASIS_TOO_WIDE',
        `the market rate is ${basis} bps from the official rate; the pair allows ${limits.maxBasisBps}`,
      );
    }
  }

  return {
    rate: marketRate ?? (officialRate as bigint),
    feedsUsed: fresh.length,
    spreadBps: Number(spread),
    oldestTimestamp: Math.min(...fresh.map((r) => r.timestamp)),
    marketRate,
    officialRate,
    basisBps: basis === null ? null : Number(basis),
    jumpBps: jump === null ? null : Number(jump),
  };
}

export function checkTolerance(toleranceBps: number, policy: Policy): void {
  if (!Number.isInteger(toleranceBps) || toleranceBps < 0 || toleranceBps > policy.maxToleranceBps) {
    throw new GuardError(
      'TOLERANCE_TOO_HIGH',
      `toleranceBps must be an integer from 0 to ${policy.maxToleranceBps}`,
    );
  }
}

/** Smallest acceptable output: the reference amount minus the tolerance. */
export function minOut(amountIn: bigint, rate: bigint, toleranceBps: number): bigint {
  if (amountIn <= 0n) throw new GuardError('INVALID_AMOUNT', 'amount must be positive');
  return (amountIn * rate * (BPS - BigInt(toleranceBps))) / (RATE_SCALE * BPS);
}

/** Signed difference between a fill and the reference, in bps. */
export function deviationBps(amountIn: bigint, amountOut: bigint, rate: bigint): number {
  if (amountIn <= 0n) throw new GuardError('INVALID_AMOUNT', 'amount must be positive');
  return Number((amountOut * RATE_SCALE * BPS) / (amountIn * rate) - BPS);
}

/** Human-readable rate, e.g. 93370763007392n -> "0.93370763007392". */
export function formatRate(rate: bigint): string {
  const whole = rate / RATE_SCALE;
  const fraction = (rate % RATE_SCALE).toString().padStart(14, '0');
  return `${whole}.${fraction}`;
}
