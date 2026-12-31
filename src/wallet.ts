// A Stellar account at a glance, for the app's home and activity screens:
//
//   GET /v1/wallets/{G...}?network=testnet
//
// What it holds, each coin valued in US dollars at the oracle's rate (the same Reflector
// FX rate the pools swap at and the guard floors payments at), and what it has done
// lately, in plain terms: converted, paid someone, received, locked a rate. Read-only:
// Horizon for balances and operations, Reflector for rates. Nothing is signed.

import { Address, StrKey, xdr } from '@stellar/stellar-sdk';
import { fromStroops, parseStroops } from './amount.ts';
import { isNetworkName, network, type NetworkConfig, type Stablecoin } from './config.ts';
import { PappusError } from './errors.ts';
import { horizonGet, loadAccount, type AccountInfo } from './horizon.ts';
import { simulateRead } from './soroban.ts';
import { rateOf } from './swap.ts';

/** Chain access, replaceable in tests. */
export const walletChain = {
  account: loadAccount,
  operations: (net: NetworkConfig, account: string, limit: number) =>
    horizonGet<{ _embedded: { records: HorizonOperation[] } }>(net, `/accounts/${account}/operations`, { order: 'desc', limit: String(limit) }),
  read: simulateRead,
  now: () => Date.now(),
};

interface HorizonAssetFields {
  asset_type?: string;
  asset_code?: string;
  asset_issuer?: string;
}

export interface HorizonOperation extends HorizonAssetFields {
  id: string;
  type: string;
  created_at: string;
  transaction_hash: string;
  transaction_successful?: boolean;
  from?: string;
  to?: string;
  amount?: string;
  source_amount?: string;
  source_asset_type?: string;
  source_asset_code?: string;
  source_asset_issuer?: string;
  funder?: string;
  account?: string;
  starting_balance?: string;
  trustor?: string;
  limit?: string;
  parameters?: Array<{ type: string; value: string }>;
  asset_balance_changes?: Array<HorizonAssetFields & { type: string; from?: string; to?: string; amount: string }>;
}

const MAX_ACTIVITY = 25;
const RATE_TTL_MS = 60_000;

function walletNetwork(value: unknown): NetworkConfig {
  const name = value ?? 'testnet';
  if (!isNetworkName(name)) throw new PappusError('INVALID_NETWORK', 'network must be "testnet" or "mainnet"');
  return network(name);
}

/** Every coin Pappus knows on the network, by "CODE:ISSUER". */
function knownCoins(net: NetworkConfig): Map<string, Stablecoin> {
  return new Map([...Object.values(net.stablecoins), ...Object.values(net.swapCoins)].map((c) => [`${c.code}:${c.issuer}`, c]));
}

const assetCode = (a: HorizonAssetFields) => (a.asset_type === 'native' ? 'XLM' : (a.asset_code ?? '?'));

// --- Rates --------------------------------------------------------------------------

const rateCache = new Map<string, { at: number; perUsd: bigint | null }>();

/**
 * Units of `fiat` per US dollar (14 decimals), cached for a minute. Null without a rate. From
 * Reflector's FX oracle, or the coin's own feed: a Treasury coin's FX Feed prices it in dollars.
 */
async function perUsd(net: NetworkConfig, fiat: string, oracle = net.oracles.fx): Promise<bigint | null> {
  if (fiat === 'USD') return 10n ** 14n;
  const key = `${net.name}:${oracle}:${fiat}`;
  const hit = rateCache.get(key);
  if (hit && walletChain.now() - hit.at < RATE_TTL_MS) return hit.perUsd;
  const asset = [xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Other'), xdr.ScVal.scvSymbol(fiat)])];
  const lastPrice = () => walletChain.read(net, oracle, 'lastprice', asset) as Promise<{ price: bigint } | null>;
  let last: { price: bigint } | null;
  try {
    // A dropped read is tried once more; one that fails twice leaves the coin unpriced this time, uncached.
    last = await lastPrice().catch(lastPrice);
  } catch {
    return hit?.perUsd ?? null;
  }
  const value = last ? rateOf(last.price) : null;
  rateCache.set(key, { at: walletChain.now(), perUsd: value });
  return value;
}

/** Clears cached rates; for tests. */
export function forgetRates() {
  rateCache.clear();
}

/** The fiat a coin tracks: its configured fiat, or for a pool's test coin, its own code. */
const fiatOf = (coin: Stablecoin) => coin.fiat ?? coin.code;

// --- Activity -----------------------------------------------------------------------

export type ActivityKind = 'convert' | 'pay' | 'receive' | 'send' | 'rate_lock' | 'trustline' | 'funded' | 'contract';

export interface Activity {
  id: string;
  hash: string;
  at: string;
  kind: ActivityKind;
  /** What left the account, if anything. */
  sent: { asset: string; amount: string } | null;
  /** What arrived in it, if anything. */
  received: { asset: string; amount: string } | null;
  /** Paid in a convert-and-pay: what the other side received. */
  delivered: { asset: string; amount: string } | null;
  /** The other account, when there is one. */
  counterparty: string | null;
  /** Where a conversion filled: the order book, or the FX Pools (through the router between currencies). */
  venue: 'stellar_dex' | 'fx_pool' | null;
  successful: boolean;
}

const figure = (asset: string, amount: string) => ({ asset, amount: fromStroops(parseStroops(amount)) });

/** The contract an invoke_host_function operation called, from its first parameter. */
function calledContract(op: HorizonOperation): string | null {
  const first = op.parameters?.[0];
  if (!first || first.type !== 'Address') return null;
  try {
    return Address.fromScVal(xdr.ScVal.fromXDR(first.value, 'base64')).toString();
  } catch {
    return null;
  }
}

/** One operation, in the account's terms. Null for operations that don't move money or change what it can hold. */
export function describe(net: NetworkConfig, account: string, op: HorizonOperation): Activity | null {
  const base = { id: op.id, hash: op.transaction_hash, at: op.created_at, successful: op.transaction_successful !== false, delivered: null, venue: null };
  switch (op.type) {
    case 'path_payment_strict_send':
    case 'path_payment_strict_receive': {
      const sent = figure(op.source_asset_type === 'native' ? 'XLM' : (op.source_asset_code ?? '?'), op.source_amount ?? '0');
      const got = figure(assetCode(op), op.amount ?? '0');
      if (op.from === account && op.to === account) return { ...base, kind: 'convert', sent, received: got, counterparty: null, venue: 'stellar_dex' };
      if (op.from === account) return { ...base, kind: 'pay', sent, received: null, delivered: got, counterparty: op.to ?? null, venue: 'stellar_dex' };
      return { ...base, kind: 'receive', sent: null, received: got, counterparty: op.from ?? null };
    }
    case 'payment': {
      const moved = figure(assetCode(op), op.amount ?? '0');
      if (op.from === account && op.to === account) return null;
      return op.from === account
        ? { ...base, kind: 'send', sent: moved, received: null, counterparty: op.to ?? null }
        : { ...base, kind: 'receive', sent: null, received: moved, counterparty: op.from ?? null };
    }
    case 'create_account':
      return op.account === account
        ? { ...base, kind: 'funded', sent: null, received: figure('XLM', op.starting_balance ?? '0'), counterparty: op.funder ?? null }
        : { ...base, kind: 'send', sent: figure('XLM', op.starting_balance ?? '0'), received: null, counterparty: op.account ?? null };
    case 'change_trust':
      // Removing a trustline (limit 0) isn't worth a line in the feed.
      if (op.trustor !== account || op.limit === '0.0000000') return null;
      return { ...base, kind: 'trustline', sent: null, received: null, counterparty: null, delivered: { asset: assetCode(op), amount: '0.0000000' } };
    case 'invoke_host_function': {
      const changes = op.asset_balance_changes ?? [];
      const out = changes.find((c) => c.from === account);
      const into = changes.find((c) => c.to === account);
      if (!out && !into) return null;
      const contract = calledContract(op);
      const pools = new Set([...Object.values(net.swapPools), ...(net.swapRouter ? [net.swapRouter] : [])]);
      const sent = out ? figure(assetCode(out), out.amount) : null;
      const received = into ? figure(assetCode(into), into.amount) : null;
      if (contract && pools.has(contract)) {
        // A swap: what the account sold went in; what's bought came back to it, or went on to someone else.
        const elsewhere = changes.filter((c) => c.to && c.to !== account && !pools.has(c.to) && StrKey.isValidEd25519PublicKey(c.to)).at(-1);
        if (!received && elsewhere) {
          return { ...base, kind: 'pay', sent, received: null, delivered: figure(assetCode(elsewhere), elsewhere.amount), counterparty: elsewhere.to!, venue: 'fx_pool' };
        }
        return { ...base, kind: 'convert', sent, received, counterparty: null, venue: 'fx_pool' };
      }
      if (contract && contract === net.hedgeContract) return { ...base, kind: 'rate_lock', sent, received, counterparty: null };
      return { ...base, kind: 'contract', sent, received, counterparty: contract };
    }
    default:
      return null;
  }
}

// --- The overview -------------------------------------------------------------------

export async function walletOverview(accountValue: string, query: { network?: unknown }) {
  const net = walletNetwork(query.network);
  if (!StrKey.isValidEd25519PublicKey(accountValue)) throw new PappusError('INVALID_ACCOUNT', 'account must be a G... Stellar account');
  const account = accountValue;
  const [info, ops] = await Promise.all([walletChain.account(net, account), walletChain.operations(net, account, 60).catch(() => null)]);
  const explorer = `${net.explorerUrl}/account/${account}`;
  if (!info) return { network: net.name, account, exists: false, totalUsd: '0.00', balances: [], activity: [], explorer };

  const coins = knownCoins(net);
  const rows = (info as AccountInfo & { balances: Array<HorizonAssetFields & { balance: string }> }).balances;
  const balances = await Promise.all(
    rows.map(async (b) => {
      const code = assetCode(b);
      const coin = b.asset_type === 'native' ? null : (coins.get(`${b.asset_code}:${b.asset_issuer}`) ?? null);
      const amount = parseStroops(b.balance);
      const rate = coin ? await perUsd(net, fiatOf(coin), coin.oracle) : null;
      // Dollars at the oracle's rate: amount ÷ (units per dollar), in stroops.
      const usd = rate ? (amount * 10n ** 14n) / rate : null;
      return {
        asset: code,
        issuer: b.asset_type === 'native' ? null : (b.asset_issuer ?? null),
        name: coin ? (coin.code === 'USDC' ? 'US dollar' : coin.code === 'EURC' ? 'Euro' : coinName(coin.code)) : code === 'XLM' ? 'Stellar lumens' : code,
        amount: fromStroops(amount),
        usd: usd === null ? null : fromStroops(usd),
        perUsd: rate && rate !== 10n ** 14n ? formatRate(rate) : null,
        simulated: !!coin?.simulated,
        known: !!coin || b.asset_type === 'native',
      };
    }),
  );
  // Most valuable first; lumens (unpriced here) last.
  const worth = (b: { usd: string | null }) => (b.usd ? parseStroops(b.usd) : -1n);
  balances.sort((a, b) => (worth(b) > worth(a) ? 1 : worth(b) < worth(a) ? -1 : 0));
  const total = balances.reduce((sum, b) => sum + (b.usd ? parseStroops(b.usd) : 0n), 0n);
  const activity = (ops?._embedded.records ?? [])
    .map((op) => describe(net, account, op))
    .filter((a): a is Activity => a !== null)
    .slice(0, MAX_ACTIVITY);
  return {
    network: net.name,
    account,
    exists: true,
    // Two places: a headline figure, not an amount to move.
    totalUsd: (Number(fromStroops(total))).toFixed(2),
    balances,
    activity,
    explorer,
  };
}

const NAMES: Record<string, string> = {
  ARS: 'Argentine peso',
  BRL: 'Brazilian real',
  MXN: 'Mexican peso',
  pMXN: 'Mexican peso, reserve-issued',
  tUSDY: 'Treasury coin (test USDY)',
  PEN: 'Peruvian sol',
  NGNC: 'Nigerian naira',
  COP: 'Colombian peso',
};
const coinName = (code: string) => NAMES[code] ?? code;

function formatRate(rate: bigint): string {
  const one = 10n ** 14n;
  const whole = rate / one;
  const frac = (rate % one).toString().padStart(14, '0').slice(0, 4).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}
