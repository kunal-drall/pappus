// Corridors: USDC into a local currency, ending at a licensed anchor's payout.
//
// On-chain liquidity for local-currency coins on Stellar is thin, so a quote
// alone is not enough. For each corridor this reports, live:
//   - the reference rate (Reflector FX),
//   - the largest amount the Stellar DEX converts at or above the guard floor right now,
//   - the anchor's published cash-out terms (SEP-24 /info: limits and fees).

import { DEFAULT_POLICY, defaultTolerance, isNetworkName, network, type NetworkConfig, type Stablecoin } from './config.ts';
import { PappusError } from './errors.ts';
import { fromStroops, parseStroops, toStroops } from './amount.ts';
import { formatRate, minOut } from './guard.ts';
import { stellarDexRoutes } from './horizon.ts';
import { getReference } from './oracle.ts';

/** Supported pairs: USDC <-> EURC, and USDC <-> each local-currency coin. */
/** An amount an anchor published as a JSON number, as a 7-decimal string; null if absent or not a finite number ≥ 0. */
export function anchorAmount(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  // 7 places is Stellar's precision. toFixed switches to exponent notation from 1e21,
  // where every double is a whole number, so BigInt prints those exactly.
  return fromStroops(parseStroops(value >= 1e21 ? BigInt(value).toString() : value.toFixed(7)));
}

export function supportedPairs(net: NetworkConfig): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  const coins = Object.values(net.stablecoins);
  for (const coin of coins) {
    if (coin.code === 'USDC') continue;
    pairs.push(['USDC', coin.code], [coin.code, 'USDC']);
  }
  return pairs;
}

export function isSupportedPair(net: NetworkConfig, from: string, to: string): boolean {
  return supportedPairs(net).some(([a, b]) => a === from && b === to);
}

// ---------------------------------------------------------------------------

const LADDER = ['1', '5', '10', '25', '50', '100', '250', '500', '1000', '2500', '5000', '10000', '25000', '50000'];

async function clears(net: NetworkConfig, from: Stablecoin, to: Stablecoin, amount: bigint, rate: bigint, toleranceBps: number) {
  const routes = await stellarDexRoutes(net, from, to, amount).catch(() => []);
  const best = routes.reduce((m, r) => (r.amountOut > m ? r.amountOut : m), 0n);
  return { ok: best > 0n && best >= minOut(amount, rate, toleranceBps), best };
}

/**
 * Largest amount (in `from` units) the Stellar DEX converts at or above the
 * guard floor right now. Tries a ladder of sizes in parallel, then narrows
 * between the last size that passed and the first that failed.
 */
export async function maxSafeAmount(net: NetworkConfig, from: Stablecoin, to: Stablecoin, rate: bigint, toleranceBps: number) {
  const ladder = LADDER.map((a) => toStroops(a));
  const results = await Promise.all(ladder.map((a) => clears(net, from, to, a, rate, toleranceBps)));
  const firstFail = results.findIndex((r) => !r.ok);
  if (firstFail === 0) return { amount: 0n, probes: ladder.length };
  if (firstFail === -1) return { amount: ladder[ladder.length - 1], probes: ladder.length, atLeast: true };
  let lo = ladder[firstFail - 1];
  let hi = ladder[firstFail];
  let probes = ladder.length;
  for (let i = 0; i < 6 && hi - lo > lo / 50n; i++) {
    const mid = (lo + hi) / 2n;
    probes++;
    if ((await clears(net, from, to, mid, rate, toleranceBps)).ok) lo = mid;
    else hi = mid;
  }
  return { amount: lo, probes };
}

// ---------------------------------------------------------------------------

interface Sep24Asset {
  enabled?: boolean;
  min_amount?: number;
  max_amount?: number;
  fee_fixed?: number;
  fee_percent?: number;
}

const infoCache = new Map<string, { at: number; body: { withdraw?: Record<string, Sep24Asset> } | null; error: string | null }>();

async function sep24Info(url: string) {
  const cached = infoCache.get(url);
  if (cached && Date.now() - cached.at < 10 * 60_000) return cached;
  let entry: { at: number; body: { withdraw?: Record<string, Sep24Asset> } | null; error: string | null };
  try {
    const res = await fetch(`${url}/info`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(8_000) });
    entry = res.ok
      ? { at: Date.now(), body: (await res.json()) as { withdraw?: Record<string, Sep24Asset> }, error: null }
      : { at: Date.now(), body: null, error: `anchor returned ${res.status}` };
  } catch (error) {
    entry = { at: Date.now(), body: null, error: error instanceof Error ? error.message : String(error) };
  }
  infoCache.set(url, entry);
  return entry;
}

const corridorCache = new Map<string, { at: number; value: unknown }>();

export async function getCorridors(input: { network?: unknown; toleranceBps?: unknown }) {
  const name = input.network ?? 'mainnet';
  if (!isNetworkName(name)) throw new PappusError('INVALID_NETWORK', 'network must be "testnet" or "mainnet"');
  const net = network(name);
  // Without a tolerance, each corridor is measured at its pair's default (2% for ARS, 0.5% otherwise).
  const fixedTolerance = input.toleranceBps === undefined ? null : Number(input.toleranceBps);
  if (fixedTolerance !== null && (!Number.isInteger(fixedTolerance) || fixedTolerance < 0 || fixedTolerance > DEFAULT_POLICY.maxToleranceBps)) {
    throw new PappusError('TOLERANCE_TOO_HIGH', `toleranceBps must be a whole number from 0 to ${DEFAULT_POLICY.maxToleranceBps}`);
  }
  const key = `${net.name}:${fixedTolerance ?? 'default'}`;
  const cached = corridorCache.get(key);
  if (cached && Date.now() - cached.at < 60_000) return cached.value;

  const usdc = net.stablecoins.USDC;
  const locals = Object.values(net.stablecoins).filter((c) => c.anchor);
  const corridors = await Promise.all(
    locals.map(async (coin) => {
      const anchor = coin.anchor!;
      const [ref, info] = await Promise.all([getReference(net, usdc, coin), sep24Info(anchor.sep24)]);
      const rate = ref.reference?.rate ?? null;
      const toleranceBps = fixedTolerance ?? defaultTolerance(usdc, coin);
      const capacity = rate ? await maxSafeAmount(net, usdc, coin, rate, toleranceBps) : null;
      const withdraw = info.body?.withdraw?.[coin.code] ?? null;
      return {
        id: `USDC-${coin.code}`,
        country: anchor.country,
        currency: coin.fiat,
        token: { code: coin.code, issuer: coin.issuer },
        reference: {
          rate: rate === null ? null : formatRate(rate),
          perUsd: rate === null ? null : (Number(rate) / 1e14).toFixed(4),
          sources: ref.reference?.feedsUsed ?? 0,
          error: ref.error,
        },
        onChain: capacity
          ? {
              maxSafeUsdc: fromStroops(capacity.amount),
              atLeast: capacity.atLeast ?? false,
              toleranceBps,
              note:
                capacity.amount === 0n
                  ? 'No size converts at or above the guard floor on the Stellar DEX right now.'
                  : `Up to ${fromStroops(capacity.amount)} USDC converts at or above the guard floor right now.`,
            }
          : null,
        cashOut: {
          anchor: anchor.name,
          homeDomain: anchor.homeDomain,
          payout: anchor.payout,
          protocol: 'SEP-24',
          live: withdraw?.enabled ?? null,
          // Anchors publish JSON numbers; amounts leave here as decimal strings like every other amount.
          minAmount: anchorAmount(withdraw?.min_amount),
          maxAmount: anchorAmount(withdraw?.max_amount),
          feeFixed: anchorAmount(withdraw?.fee_fixed),
          feePercent: typeof withdraw?.fee_percent === 'number' ? withdraw.fee_percent : null,
          error: info.error,
        },
      };
    }),
  );
  const value = { network: net.name, toleranceBps: fixedTolerance, corridors, checkedAt: new Date().toISOString() };
  corridorCache.set(key, { at: Date.now(), value });
  return value;
}
