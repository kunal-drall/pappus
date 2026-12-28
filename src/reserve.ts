// FX Reserves: coins minted against dollars, and the proof of what backs them.
//
//   GET /v1/reserves?network=testnet
//
// For each reserve this reads, without trusting Pappus's own records:
//
//   backing    dollars held and coin outstanding, from the contract, with their ratio
//              at the oracle's latest rate and the floor a mint can't go below
//   issuer     whether the coin's issuing account is locked (master key weight 0 and no
//              other signer), from the ledger: if so, no key can create the coin, and
//              the reserve, which mints only for dollars paid in, is its only source
//   exposure   the reserve owes the currency and holds dollars, so it loses when the
//              currency strengthens. A business that locked a rate to pay dollars later
//              (buy_usd) leaves the rate-lock pool gaining in that same move, and one
//              that locked a rate to be paid in dollars (sell_usd) leaves it losing. The
//              two books offset, and `net` is the short that's left to hedge.

import { Keypair, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { isNetworkName, network, type NetworkConfig } from './config.ts';
import { PappusError } from './errors.ts';
import { fromStroops } from './amount.ts';
import { rpcServer, simulateRead } from './soroban.ts';

const BPS = 10_000n;
const ONE = 10n ** 14n;
/** The most rate locks read for the exposure: the newest ones, since older ones have settled. */
const MAX_LOCKS = 200;

interface RawBacking {
  usd: bigint;
  supply: bigint;
  liabilities: bigint;
  ratio_bps: bigint | null | undefined;
  min_ratio_bps: number;
  rate: bigint;
  rate_at: bigint;
}

interface RawReserveState {
  usd: bigint;
  local: bigint;
}

export interface OpenLock {
  currency: string;
  side: 'buy_usd' | 'sell_usd';
  /** Dollars, in stroops. */
  notional: bigint;
}

/** Chain access, replaceable in tests. */
export const reserveChain = {
  read: simulateRead as (net: NetworkConfig, contract: string, method: string, args?: xdr.ScVal[]) => Promise<unknown>,
  issuer: issuerKeys,
};

/** The issuing account's master key weight and how many other signers it has; null if it doesn't exist. */
async function issuerKeys(net: NetworkConfig, account: string): Promise<{ masterWeight: number; signers: number } | null> {
  const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(account).xdrPublicKey() }));
  const { entries } = await rpcServer(net).getLedgerEntries(key);
  const data = entries[0]?.val as unknown as { type: string; account: { thresholds: { value: Uint8Array } | Uint8Array; signers: unknown[] } } | undefined;
  if (!data || data.type !== 'account') return null;
  const t = data.account.thresholds;
  // [master weight, low, medium, high]
  const bytes = t instanceof Uint8Array ? t : t.value;
  return { masterWeight: bytes[0], signers: data.account.signers.length };
}

const percent = (bps: bigint) => `${(Number(bps) / 100).toFixed(2)}`;
const rateText = (rate: bigint) => {
  const whole = rate / ONE;
  const frac = (rate % ONE).toString().padStart(14, '0').slice(0, 4).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
};

/**
 * The currency risk the reserve and the rate-lock book carry together, in dollars of
 * exposure to the currency strengthening. `short` loses in that move: the coin the
 * reserve owes, plus locks that pay businesses dollars' worth when it strengthens
 * (sell_usd). `long` gains: locks for businesses that will pay dollars (buy_usd).
 * Each lock counts at its full amount, which is its exposure until its cap binds.
 */
export function netExposure(liabilities: bigint, locks: OpenLock[], currency: string) {
  let buyUsd = 0n;
  let sellUsd = 0n;
  for (const lock of locks) {
    if (lock.currency !== currency) continue;
    if (lock.side === 'buy_usd') buyUsd += lock.notional;
    else sellUsd += lock.notional;
  }
  const short = liabilities + sellUsd;
  const offset = buyUsd < short ? buyUsd : short;
  return {
    currency,
    reserveOwes: fromStroops(liabilities),
    locks: { buyUsd: fromStroops(buyUsd), sellUsd: fromStroops(sellUsd) },
    short: fromStroops(short),
    long: fromStroops(buyUsd),
    // Positive: still short the currency; negative: the locks more than cover it.
    net: fromStroops(short - buyUsd),
    offsetPercent: short > 0n ? percent((offset * BPS * 100n) / short / 100n) : null,
  };
}

const variant = (v: unknown) => (Array.isArray(v) ? String(v[0]) : String(v));

/** Open rate locks from the FX Hedge contract, newest first. */
async function openLocks(net: NetworkConfig): Promise<OpenLock[]> {
  if (!net.hedgeContract) return [];
  const count = Number((await reserveChain.read(net, net.hedgeContract, 'count')) as bigint);
  const ids = Array.from({ length: Math.min(count, MAX_LOCKS) }, (_, i) => count - i);
  const hedges = await Promise.all(
    ids.map((id) =>
      reserveChain.read(net, net.hedgeContract!, 'hedge', [nativeToScVal(BigInt(id), { type: 'u64' })]).catch(() => null),
    ),
  );
  return hedges.flatMap((h) => {
    const raw = h as { currency: string; side: unknown; notional: bigint; status: unknown } | null;
    if (!raw || variant(raw.status) !== 'Open') return [];
    return [{ currency: String(raw.currency), side: variant(raw.side) === 'BuyUsd' ? 'buy_usd' : 'sell_usd', notional: BigInt(raw.notional) } as OpenLock];
  });
}

export function reserveView(net: NetworkConfig, code: string, contract: string, b: RawBacking, state: RawReserveState, issuer: { masterWeight: number; signers: number } | null, locks: OpenLock[]) {
  const coin = net.swapCoins[code];
  const ratio = b.ratio_bps === null || b.ratio_bps === undefined ? null : BigInt(b.ratio_bps);
  return {
    code,
    currency: coin?.fiat ?? null,
    contract,
    coin: coin ? { code: coin.code, issuer: coin.issuer } : null,
    backing: {
      usd: fromStroops(b.usd),
      supply: fromStroops(b.supply),
      liabilities: fromStroops(b.liabilities),
      ratioPercent: ratio === null ? null : percent(ratio),
      floorPercent: percent(BigInt(b.min_ratio_bps)),
      rate: rateText(b.rate),
      rateAt: new Date(Number(b.rate_at) * 1000).toISOString(),
      // What could still be minted before the floor or a trading limit stops it.
      canMint: fromStroops(state.local),
    },
    issuer: coin
      ? {
          account: coin.issuer,
          locked: issuer !== null && issuer.masterWeight === 0 && issuer.signers === 0,
          masterWeight: issuer?.masterWeight ?? null,
          otherSigners: issuer?.signers ?? null,
        }
      : null,
    exposure: netExposure(b.liabilities, locks, coin?.fiat ?? code),
    explorer: `${net.explorerUrl}/contract/${contract}`,
  };
}

export async function getReserves(query: { network?: unknown }) {
  const name = query.network ?? 'testnet';
  if (!isNetworkName(name)) throw new PappusError('INVALID_NETWORK', 'network must be "testnet" or "mainnet"');
  const net = network(name);
  const locks = await openLocks(net).catch(() => []);
  const reserves = await Promise.all(
    Object.entries(net.reserves).map(async ([code, contract]) => {
      const coin = net.swapCoins[code];
      const [backing, state, issuer] = await Promise.all([
        reserveChain.read(net, contract, 'backing') as Promise<RawBacking>,
        reserveChain.read(net, contract, 'reserves') as Promise<RawReserveState>,
        coin ? reserveChain.issuer(net, coin.issuer).catch(() => null) : Promise.resolve(null),
      ]);
      return reserveView(net, code, contract, backing, state, issuer, locks);
    }),
  );
  return { network: net.name, reserves };
}
