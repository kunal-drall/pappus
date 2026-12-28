import type { NetworkConfig, Stablecoin } from './config.ts';
import { PappusError } from './errors.ts';
import { fromStroops, parseStroops } from './amount.ts';

export interface PathAsset {
  code: string;
  issuer: string | null;
}

export interface Route {
  venue: string;
  amountOut: bigint;
  path: PathAsset[];
}

export function assetType(code: string): 'credit_alphanum4' | 'credit_alphanum12' {
  return code.length <= 4 ? 'credit_alphanum4' : 'credit_alphanum12';
}

export async function horizonGet<T>(net: NetworkConfig, path: string, params?: Record<string, string>): Promise<T | null> {
  const url = new URL(path, net.horizonUrl);
  for (const [key, value] of Object.entries(params ?? {})) url.searchParams.set(key, value);
  const response = await fetch(url, { headers: { accept: 'application/json' } });
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new PappusError('HORIZON_ERROR', `Horizon ${response.status} for ${url.pathname}`, 502);
  }
  return (await response.json()) as T;
}

interface StrictSendRecord {
  destination_amount: string;
  path: Array<{ asset_type: string; asset_code?: string; asset_issuer?: string }>;
}

/**
 * Routes through Stellar's built-in exchange: order books and classic AMM pools,
 * found by Horizon's path finder. Read-only; nothing is signed.
 */
export async function stellarDexRoutes(
  net: NetworkConfig,
  from: Stablecoin,
  to: Stablecoin,
  amountIn: bigint,
): Promise<Route[]> {
  const body = await horizonGet<{ _embedded: { records: StrictSendRecord[] } }>(net, '/paths/strict-send', {
    source_asset_type: assetType(from.code),
    source_asset_code: from.code,
    source_asset_issuer: from.issuer,
    source_amount: fromStroops(amountIn),
    destination_assets: `${to.code}:${to.issuer}`,
  });
  return (body?._embedded.records ?? []).map((record) => ({
    venue: record.path.length === 0 ? 'stellar-dex (direct)' : `stellar-dex (${record.path.length} hop)`,
    amountOut: parseStroops(record.destination_amount),
    path: record.path.map((p) => ({
      code: p.asset_type === 'native' ? 'XLM' : (p.asset_code ?? ''),
      issuer: p.asset_type === 'native' ? null : (p.asset_issuer ?? null),
    })),
  }));
}

interface StrictReceiveRecord {
  source_amount: string;
  path: Array<{ asset_type: string; asset_code?: string; asset_issuer?: string }>;
}

/** A way to buy an exact amount on the order book: what it costs in the coin sold, and the path. */
export interface Cost {
  amountIn: bigint;
  path: PathAsset[];
}

/** What buying exactly `amountOut` of `to` costs in `from` on Stellar's exchange, by Horizon's strict-receive path finder. Read-only. */
export async function stellarDexCosts(net: NetworkConfig, from: Stablecoin, to: Stablecoin, amountOut: bigint): Promise<Cost[]> {
  const body = await horizonGet<{ _embedded: { records: StrictReceiveRecord[] } }>(net, '/paths/strict-receive', {
    source_assets: `${from.code}:${from.issuer}`,
    destination_asset_type: assetType(to.code),
    destination_asset_code: to.code,
    destination_asset_issuer: to.issuer,
    destination_amount: fromStroops(amountOut),
  });
  return (body?._embedded.records ?? []).map((record) => ({
    amountIn: parseStroops(record.source_amount),
    path: record.path.map((p) => ({
      code: p.asset_type === 'native' ? 'XLM' : (p.asset_code ?? ''),
      issuer: p.asset_type === 'native' ? null : (p.asset_issuer ?? null),
    })),
  }));
}

interface HorizonBalance {
  asset_type: string;
  asset_code?: string;
  asset_issuer?: string;
  balance: string;
}

export interface AccountInfo {
  sequence: string;
  balances: HorizonBalance[];
}

export async function loadAccount(net: NetworkConfig, accountId: string): Promise<AccountInfo | null> {
  return horizonGet<AccountInfo>(net, `/accounts/${accountId}`);
}

/** Balance of `coin` held by an account, or null if it has no trustline. */
export function balanceOf(account: AccountInfo, coin: Stablecoin): bigint | null {
  const line = account.balances.find((b) => b.asset_code === coin.code && b.asset_issuer === coin.issuer);
  return line ? parseStroops(line.balance) : null;
}
