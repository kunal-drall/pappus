import {
  defaultTolerance,
  isNetworkName,
  network,
  type NetworkConfig,
  type Stablecoin,
} from './config.ts';

export { defaultTolerance };
import { PappusError } from './errors.ts';
import { fromStroops, toStroops } from './amount.ts';
import {
  GuardError,
  RATE_SCALE,
  checkTolerance,
  deviationBps,
  formatRate,
  minOut,
  type FeedReading,
  type Reference,
} from './guard.ts';
import { getReference, type ReferenceResult } from './oracle.ts';
import { stellarDexRoutes, type Route } from './horizon.ts';
import { isSupportedPair, maxSafeAmount, supportedPairs } from './corridors.ts';
import { QUOTE_TTL_SEC, signQuote } from './tokens.ts';

export interface QuoteInput {
  network?: unknown;
  from?: unknown;
  to?: unknown;
  amount?: unknown;
  toleranceBps?: unknown;
  /** Optional fee for the app integrating Pappus, in bps of the amount sent. */
  feeBps?: unknown;
}

/** Ceiling on integrator fees, so an integration can't quietly take a large cut. */
export const MAX_FEE_BPS = 200;

export interface EvaluatedRoute extends Route {
  rate: bigint;
  deviationBps: number | null;
  /** True when the route pays at least the guard's floor. */
  safe: boolean;
}

export type Verdict = 'ok' | 'no_safe_route' | 'no_route' | 'no_reference';

export interface Quote {
  net: NetworkConfig;
  from: Stablecoin;
  to: Stablecoin;
  /** Gross amount the sender pays. */
  amountIn: bigint;
  /** Integrator fee, paid in the `from` asset. */
  fee: bigint;
  feeBps: number;
  /** Amount actually converted: amountIn - fee. */
  netIn: bigint;
  toleranceBps: number;
  reference: ReferenceResult;
  minOut: bigint | null;
  routes: EvaluatedRoute[];
  best: EvaluatedRoute | null;
  verdict: Verdict;
  reason: string | null;
  quotedAt: Date;
  /** Signed id that locks `minOut` for building a payment until `expiresAt`. Only for verdict "ok". */
  id: string | null;
  expiresAt: Date | null;
  /** When refused: the largest gross amount that clears the floor right now (null if unknown). */
  maxSafe: { amount: bigint; atLeast: boolean } | null;
}

export interface QuoteRequest {
  net: NetworkConfig;
  from: Stablecoin;
  to: Stablecoin;
  amountIn: bigint;
  toleranceBps: number;
  feeBps: number;
}


/** Split the integrator fee off the gross amount. Rounds the fee down. */
export function splitFee(amountIn: bigint, feeBps: number): { fee: bigint; netIn: bigint } {
  const fee = (amountIn * BigInt(feeBps)) / 10_000n;
  return { fee, netIn: amountIn - fee };
}

/** Validate a quote request body. */
export function parseQuoteInput(input: QuoteInput): QuoteRequest {
  const netName = input.network ?? 'testnet';
  if (!isNetworkName(netName)) throw new PappusError('INVALID_NETWORK', 'network must be "testnet" or "mainnet"');
  const net = network(netName);
  const from = net.stablecoins[String(input.from ?? '')];
  const to = net.stablecoins[String(input.to ?? '')];
  const supported = Object.keys(net.stablecoins).join(', ');
  if (!from || !to) throw new PappusError('UNSUPPORTED_ASSET', `from and to must be one of: ${supported}`);
  if (from.code === to.code) throw new PappusError('SAME_ASSET', 'from and to must differ');
  if (!isSupportedPair(net, from.code, to.code)) {
    const list = supportedPairs(net).map(([a, b]) => `${a}->${b}`).join(', ');
    throw new PappusError('UNSUPPORTED_PAIR', `supported pairs on ${net.name}: ${list}`);
  }
  if (typeof input.amount !== 'string') throw new PappusError('INVALID_AMOUNT', 'amount must be a decimal string');
  const toleranceBps = input.toleranceBps === undefined ? defaultTolerance(from, to) : Number(input.toleranceBps);
  const feeBps = input.feeBps === undefined ? 0 : Number(input.feeBps);
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > MAX_FEE_BPS) {
    throw new PappusError('INVALID_FEE', `feeBps must be an integer from 0 to ${MAX_FEE_BPS}`);
  }
  return { net, from, to, amountIn: toStroops(input.amount), toleranceBps, feeBps };
}

/** Score routes against the reference. Pure, so it is easy to test. */
export function evaluateRoutes(
  routes: Route[],
  amountIn: bigint,
  reference: Reference | null,
  toleranceBps: number,
): { routes: EvaluatedRoute[]; minOut: bigint | null; best: EvaluatedRoute | null } {
  const floor = reference ? minOut(amountIn, reference.rate, toleranceBps) : null;
  const evaluated = routes
    .map((route) => ({
      ...route,
      rate: (route.amountOut * RATE_SCALE) / amountIn,
      deviationBps: reference ? deviationBps(amountIn, route.amountOut, reference.rate) : null,
      safe: floor !== null && route.amountOut >= floor,
    }))
    .sort((a, b) => (a.amountOut > b.amountOut ? -1 : a.amountOut < b.amountOut ? 1 : 0));
  return { routes: evaluated, minOut: floor, best: evaluated.find((r) => r.safe) ?? null };
}

export async function getQuote(input: QuoteInput, options: { safeSize?: boolean } = {}): Promise<Quote> {
  const { net, from, to, amountIn, toleranceBps, feeBps } = parseQuoteInput(input);
  const { fee, netIn } = splitFee(amountIn, feeBps);
  if (netIn <= 0n) throw new PappusError('INVALID_AMOUNT', 'amount is too small after the fee');
  // An order book Horizon can't read is a market with no route: the verdict says so, and a
  // testnet payment can still go through the pools at the floor.
  let bookError: string | null = null;
  const [reference, routes] = await Promise.all([
    getReference(net, from, to),
    stellarDexRoutes(net, from, to, netIn).catch((error: unknown) => {
      if (!(error instanceof PappusError) || error.code !== 'HORIZON_ERROR') throw error;
      bookError = error.message;
      return [];
    }),
  ]);
  try {
    checkTolerance(toleranceBps, reference.policy);
  } catch (error) {
    if (error instanceof GuardError) throw new PappusError(error.code, error.message);
    throw error;
  }

  const scored = evaluateRoutes(routes, netIn, reference.reference, toleranceBps);
  let verdict: Verdict = 'ok';
  let reason: string | null = null;
  if (!reference.reference) {
    verdict = 'no_reference';
    reason = `No trustworthy reference price: ${reference.error?.message ?? 'unknown error'}`;
  } else if (scored.routes.length === 0) {
    verdict = 'no_route';
    reason = bookError
      ? `The ${net.name} order book couldn't be read just now (${bookError}); no route was found`
      : `No ${from.code} -> ${to.code} liquidity found on ${net.name}`;
  } else if (!scored.best) {
    const top = scored.routes[0];
    verdict = 'no_safe_route';
    reason =
      `Best route pays ${readable(top.amountOut)} ${to.code}, ${percentBelow(top.deviationBps ?? 0)} ` +
      `below the oracle reference; the floor is ${readable(scored.minOut ?? 0n)} ${to.code}`;
  }

  const quotedAt = new Date();
  let id: string | null = null;
  let expiresAt: Date | null = null;
  if (verdict === 'ok' && scored.minOut !== null) {
    const expires = Math.floor(quotedAt.getTime() / 1000) + QUOTE_TTL_SEC;
    expiresAt = new Date(expires * 1000);
    id = signQuote({ network: net.name, from: from.code, to: to.code, amountIn, feeBps, toleranceBps, minOut: scored.minOut, expiresAt: expires });
  }
  const maxSafe =
    verdict === 'no_safe_route' && reference.reference && options.safeSize !== false
      ? await safeSize(net, from, to, reference.reference.rate, toleranceBps, feeBps)
      : null;

  return {
    net,
    from,
    to,
    amountIn,
    fee,
    feeBps,
    netIn,
    toleranceBps,
    reference,
    minOut: scored.minOut,
    routes: scored.routes,
    best: scored.best,
    verdict,
    reason,
    quotedAt,
    id,
    expiresAt,
    maxSafe,
  };
}

const SAFE_SIZE_TTL_MS = 60_000;
const SAFE_SIZE_TIMEOUT_MS = 6_000;
const safeSizeCache = new Map<string, { at: number; value: Promise<{ amount: bigint; atLeast: boolean } | null> }>();

/**
 * Largest amount that converts at or above the floor now, as a gross amount (before the
 * integrator fee). Cached per pair and tolerance for a minute, and given up after a few
 * seconds so a refusal stays fast.
 */
function safeSize(net: NetworkConfig, from: Stablecoin, to: Stablecoin, rate: bigint, toleranceBps: number, feeBps: number) {
  const key = `${net.name}:${from.code}:${to.code}:${toleranceBps}`;
  const cached = safeSizeCache.get(key);
  let value = cached && Date.now() - cached.at < SAFE_SIZE_TTL_MS ? cached.value : null;
  if (!value) {
    value = maxSafeAmount(net, from, to, rate, toleranceBps).then(
      (r) => ({ amount: r.amount, atLeast: Boolean(r.atLeast) }),
      () => null,
    );
    safeSizeCache.set(key, { at: Date.now(), value });
  }
  const timeout = new Promise<null>((resolve) => setTimeout(resolve, SAFE_SIZE_TIMEOUT_MS, null).unref());
  return Promise.race([value, timeout]).then((net) =>
    net === null ? null : { amount: feeBps ? (net.amount * 10_000n) / BigInt(10_000 - feeBps) : net.amount, atLeast: net.atLeast },
  );
}

/** Amounts in human-readable reasons: two decimals and thousands separators. Exact values stay in the fields. */
const readable = (stroops: bigint) => Number(fromStroops(stroops)).toLocaleString('en-US', { maximumFractionDigits: 2 });
const percentBelow = (bps: number) => (Math.abs(bps) >= 9995 ? 'more than 99.9%' : `${(Math.abs(bps) / 100).toFixed(2)}%`);

const coinJson = (c: Stablecoin) => ({ code: c.code, issuer: c.issuer });

const assetJson = (a: FeedReading['from'], name: string) =>
  a === null ? (name === 'dex' ? 'USDC (oracle base)' : 'USD (oracle base)') : typeof a === 'string' ? a : a.stellar;

const feedJson = (f: FeedReading, now: number) => ({
  name: f.name,
  kind: f.kind,
  oracle: f.oracle,
  from: assetJson(f.from, f.name),
  to: assetJson(f.to, f.name),
  rate: f.rate === null ? null : formatRate(f.rate),
  spot: f.spot === undefined || f.spot === null ? null : formatRate(f.spot),
  records: f.records ?? 1,
  timestamp: f.timestamp,
  ageSec: f.timestamp === null ? null : Math.max(0, now - f.timestamp),
  error: f.error ?? null,
  network: f.network ?? null,
});

const routeJson = (r: EvaluatedRoute) => ({
  venue: r.venue,
  amountOut: fromStroops(r.amountOut),
  rate: formatRate(r.rate),
  deviationBps: r.deviationBps,
  safe: r.safe,
  path: r.path,
});

/** API representation: amounts as decimal strings, rates as decimals. */
export function quoteJson(q: Quote) {
  const now = Math.floor(q.quotedAt.getTime() / 1000);
  const ref = q.reference.reference;
  return {
    network: q.net.name,
    from: coinJson(q.from),
    to: coinJson(q.to),
    amountIn: fromStroops(q.amountIn),
    fee: { bps: q.feeBps, amount: fromStroops(q.fee), asset: q.from.code },
    netIn: fromStroops(q.netIn),
    toleranceBps: q.toleranceBps,
    verdict: q.verdict,
    reason: q.reason,
    minOut: q.minOut === null ? null : fromStroops(q.minOut),
    best: q.best ? routeJson(q.best) : null,
    reference: {
      source: q.reference.source,
      contract: q.reference.contract,
      rate: ref ? formatRate(ref.rate) : null,
      basis: ref ? (ref.marketRate !== null ? 'market' : 'official') : null,
      marketRate: ref?.marketRate ? formatRate(ref.marketRate) : null,
      officialRate: ref?.officialRate ? formatRate(ref.officialRate) : null,
      basisBps: ref?.basisBps ?? null,
      jumpBps: ref?.jumpBps ?? null,
      feedsUsed: ref?.feedsUsed ?? 0,
      spreadBps: ref?.spreadBps ?? null,
      oldestTimestamp: ref?.oldestTimestamp ?? null,
      error: q.reference.error,
      policy: q.reference.policy,
      limits: q.reference.limits,
      feeds: q.reference.feeds.map((f) => feedJson(f, now)),
    },
    routes: q.routes.map(routeJson),
    maxSafe: q.maxSafe ? { amount: fromStroops(q.maxSafe.amount), atLeast: q.maxSafe.atLeast } : null,
    id: q.id,
    quotedAt: q.quotedAt.toISOString(),
    expiresAt: q.expiresAt?.toISOString() ?? null,
  };
}

/**
 * How much to send so the guard floor alone covers `need` of the coin received, from a probe
 * quote's net input and floor. Rounds up, plus 0.1% so a reference tick between quotes
 * doesn't leave the floor a stroop short.
 */
export function sizeForFloor(need: bigint, probeIn: bigint, probeFloor: bigint): bigint {
  if (probeFloor <= 0n) throw new PappusError('NO_REFERENCE', 'no reference price for the conversion', 422);
  const exact = (need * probeIn + probeFloor - 1n) / probeFloor;
  return exact + exact / 1000n + 1n;
}
