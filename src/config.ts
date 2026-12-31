import { readFileSync } from 'node:fs';
import { Networks } from '@stellar/stellar-sdk';

export type NetworkName = 'testnet' | 'mainnet';

/** A Stellar stablecoin and how the oracles price it. */
export interface Stablecoin {
  code: string;
  issuer: string;
  /** Fiat currency it tracks, as named by Reflector's FX oracle; for a coin priced by its own feed, its code there. */
  fiat: string;
  /** Its own ticker in Reflector's CEX/DEX market oracle, if that oracle prices it. */
  market: string | null;
  /** Where holders cash out to local money, for local-currency coins. */
  anchor?: Anchor;
  /** A test asset issued by Pappus for the testnet simulator, not a real stablecoin. */
  simulated?: boolean;
  /** Read the fiat rate from this network's FX oracle (simulated coins use real mainnet rates). */
  fxNetwork?: NetworkName;
  /** The FX Reserve that issues it against dollars, for a reserve-backed coin. */
  reserve?: string;
  /** Its Stellar asset contract, if Reflector's Stellar DEX oracle prices it (in the DEX oracle's base, USDC). */
  dex?: string;
  /** Guard limits for pairs with this coin; defaults come from the policy. */
  limits?: Partial<PairLimits>;
  /** Default tolerance for pairs with this coin, when the caller gives none. */
  toleranceBps?: number;
  /** The SEP-40 contract that prices it for the FX pools, when that isn't the FX oracle: a Treasury coin's FX Feed. */
  oracle?: string;
  /** A tokenized Treasury fund (or its test stand-in), worth a little more than a dollar and priced in dollars. */
  treasury?: boolean;
}

/** Per-pair guard limits. Mirrors the contract's `PairConfig`. */
export interface PairLimits {
  /** Largest distance between the market rate and the official rate. */
  maxBasisBps: number;
  /** Largest move of a market feed's latest price from its window median. */
  maxJumpBps: number;
}

/** Price records a windowed market feed takes the median of: an hour at Reflector's 5-minute resolution. */
export const MARKET_WINDOW = 12;

/** Local currencies the testnet simulator issues test assets for, mirroring the mainnet corridors. */
export const SIMULATED_CORRIDORS = [
  { code: 'ARS', fiat: 'ARS', country: 'Argentina', currency: 'Argentine peso' },
  { code: 'PEN', fiat: 'PEN', country: 'Peru', currency: 'Peruvian sol' },
  { code: 'NGNC', fiat: 'NGN', country: 'Nigeria', currency: 'Nigerian naira' },
] as const;

/**
 * Test coins only the testnet FX pools trade: the oracle prices them, but they have no
 * corridor, order book or anchor, so quotes, payment links and the relayer leave them out.
 */
export const SWAP_ONLY_COINS = [
  { code: 'BRL', fiat: 'BRL', currency: 'Brazilian real' },
  { code: 'MXN', fiat: 'MXN', currency: 'Mexican peso' },
] as const;

/**
 * The test Treasury coin: a stand-in on testnet for Ondo's USDY, a note backed by short-term US
 * Treasuries that pays its yield through its price. A business holds it instead of idle dollars
 * and sells it when it pays. The FX Feed prices it with RedStone's USDY/USD record from Stellar
 * mainnet, which the keeper copies to testnet (src/feed.ts).
 */
export const TREASURY_COIN = { code: 'tUSDY', symbol: 'USDY', name: 'Treasury coin (test USDY)' } as const;

/** A Stellar anchor that pays out a local-currency coin to bank accounts. */
export interface Anchor {
  name: string;
  country: string;
  /** SEP-24 transfer server; its public /info lists limits and fees. */
  sep24: string;
  homeDomain: string;
  payout: string;
}

export interface NetworkConfig {
  name: NetworkName;
  passphrase: string;
  horizonUrl: string;
  rpcUrl: string;
  explorerUrl: string;
  /** Reflector SEP-40 oracles: fiat exchange rates, CEX/DEX market prices, and Stellar DEX prices (base USDC). */
  oracles: { fx: string; market: string; dex?: string };
  /** Symbol of the oracles' base asset (price 1 by definition). */
  oracleBase: string;
  /** Deployed FX Guard contract, if any. Without it the API computes the same rule off-chain. */
  guardContract: string | null;
  /** Uploaded Pappus Account wasm (sha256 hex), if any. Needed to create accounts. */
  accountWasmHash: string | null;
  /** Earlier Pappus Account wasm hashes: accounts made with them are still Pappus accounts. */
  previousAccountWasm: string[];
  /** Deployed FX Hedge contract (rate locks), if any. Testnet only for now. */
  hedgeContract: string | null;
  /** Deployed FX Pool contracts (oracle-priced swaps against USDC), by currency code. */
  swapPools: Record<string, string>;
  /** Deployed FX Router (swaps between two local currencies through their pools), if any. */
  swapRouter: string | null;
  /** Deployed FX Reserves (coins minted against dollars), by the coin's code. They trade like pools. */
  reserves: Record<string, string>;
  stablecoins: Record<string, Stablecoin>;
  /** Coins the FX pools trade that aren't in `stablecoins`: no quotes, links or relayed transfers. */
  swapCoins: Record<string, Stablecoin>;
  cctp: { domain: number; forwarder: string; irisUrl: string };
}

/** Limits on every quote. Mirrors the contract's `Policy`. */
export interface Policy {
  maxAgeSec: number;
  maxSpreadBps: number;
  minFeeds: number;
  maxToleranceBps: number;
}

export const DEFAULT_POLICY: Policy = {
  maxAgeSec: 900, // three Reflector update periods (300 s each)
  maxSpreadBps: 100, // fiat rate and market rate must agree within 1%
  minFeeds: 2,
  maxToleranceBps: 300,
};

export const DEFAULT_TOLERANCE_BPS = 50;

const env = (key: string): string | undefined => {
  const value = process.env[key]?.trim();
  return value ? value : undefined;
};

interface Deployment {
  guard?: { contract?: string };
  wasm?: { pq_account?: string };
  pq_account_previous?: Array<{ wasm?: string }>;
  simulation?: { issuer?: string };
  hedge?: { contract?: string };
  pools?: Record<string, { contract?: string }>;
  reserves?: Record<string, { contract?: string; symbol?: string; coin?: { code?: string; issuer?: string } }>;
  router?: { contract?: string };
  treasury?: { coin?: { code?: string; issuer?: string }; feed?: { contract?: string } };
}

/** FX Pool contracts by currency: PAPPUS_<NET>_SWAP_POOLS ("ARS=C…,PEN=C…"), else those scripts/deploy-pool.ts recorded. */
function swapPools(name: NetworkName): Record<string, string> {
  const listed = env(`PAPPUS_${name.toUpperCase()}_SWAP_POOLS`);
  if (listed) return Object.fromEntries(listed.split(',').map((pair) => pair.trim().split('=') as [string, string]).filter(([code, id]) => code && id));
  const pools = Object.entries(deployment(name).pools ?? {}).flatMap(([code, p]) => (p.contract ? [[code, p.contract]] : []));
  // A reserve has the pool's interface, so it trades, quotes and routes as one.
  return Object.fromEntries([...pools, ...Object.entries(reserves(name))]);
}

/** FX Reserve contracts by the code of the coin each issues, as scripts/deploy-reserve.ts recorded them. */
function reserves(name: NetworkName): Record<string, string> {
  return Object.fromEntries(Object.entries(deployment(name).reserves ?? {}).flatMap(([code, r]) => (r.contract ? [[code, r.contract]] : [])));
}

/** The coins the reserves issue: test coins whose only minter is their reserve. */
function reserveCoins(name: NetworkName): Record<string, Stablecoin> {
  return Object.fromEntries(
    Object.entries(deployment(name).reserves ?? {}).flatMap(([code, r]) =>
      r.contract && r.coin?.issuer && r.symbol ? [[code, { code, issuer: r.coin.issuer, fiat: r.symbol, market: null, simulated: true, reserve: r.contract }]] : [],
    ),
  );
}

/** Test assets for the simulator, once scripts/sim-setup.ts has issued them. */
function simulatedCoins(): Record<string, Stablecoin> {
  const issuer = env('PAPPUS_SIM_ISSUER') ?? deployment('testnet').simulation?.issuer;
  if (!issuer) return {};
  return Object.fromEntries(
    SIMULATED_CORRIDORS.map((c) => [c.code, { code: c.code, issuer, fiat: c.fiat, market: null, simulated: true, fxNetwork: 'mainnet' as const }]),
  );
}

/** Pool-only test coins, from the same test issuer as the simulator's. */
function swapOnlyCoins(): Record<string, Stablecoin> {
  const issuer = env('PAPPUS_SIM_ISSUER') ?? deployment('testnet').simulation?.issuer;
  if (!issuer) return {};
  return Object.fromEntries(SWAP_ONLY_COINS.map((c) => [c.code, { code: c.code, issuer, fiat: c.fiat, market: null, simulated: true }]));
}

/** The test Treasury coin, once scripts/deploy-treasury.ts has issued it and created its feed. */
function treasuryCoins(name: NetworkName): Record<string, Stablecoin> {
  const t = deployment(name).treasury;
  const code = t?.coin?.code;
  if (!code || !t?.coin?.issuer || !t.feed?.contract) return {};
  return { [code]: { code, issuer: t.coin.issuer, fiat: TREASURY_COIN.symbol, market: null, simulated: true, oracle: t.feed.contract, treasury: true } };
}

/** Contracts recorded by scripts/deploy.ts in deployments/<network>.json. */
function deployment(name: NetworkName): Deployment {
  try {
    return JSON.parse(readFileSync(new URL(`../deployments/${name}.json`, import.meta.url), 'utf8')) as Deployment;
  } catch {
    return {};
  }
}

// Addresses checked on 2026-12-26 against Circle's stellar.toml, Circle's CCTP
// docs and developers.stellar.org/docs/data/oracles/oracle-providers.
const NETWORKS: Record<NetworkName, () => NetworkConfig> = {
  testnet: () => ({
    name: 'testnet',
    passphrase: Networks.TESTNET,
    horizonUrl: env('PAPPUS_TESTNET_HORIZON_URL') ?? 'https://horizon-testnet.stellar.org',
    rpcUrl: env('PAPPUS_TESTNET_RPC_URL') ?? 'https://soroban-testnet.stellar.org',
    explorerUrl: 'https://stellar.expert/explorer/testnet',
    oracles: {
      fx: 'CCSSOHTBL3LEWUCBBEB5NJFC2OKFRC74OWEIJIZLRJBGAAU4VMU5NV4W',
      market: 'CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63',
    },
    oracleBase: 'USD',
    guardContract: env('PAPPUS_TESTNET_GUARD') ?? deployment('testnet').guard?.contract ?? null,
    accountWasmHash: env('PAPPUS_TESTNET_ACCOUNT_WASM') ?? deployment('testnet').wasm?.pq_account ?? null,
    previousAccountWasm: (deployment('testnet').pq_account_previous ?? []).flatMap((p) => (p.wasm ? [p.wasm] : [])),
    hedgeContract: env('PAPPUS_TESTNET_HEDGE') ?? deployment('testnet').hedge?.contract ?? null,
    swapPools: swapPools('testnet'),
    reserves: reserves('testnet'),
    swapRouter: env('PAPPUS_TESTNET_SWAP_ROUTER') ?? deployment('testnet').router?.contract ?? null,
    stablecoins: {
      USDC: {
        code: 'USDC',
        issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
        fiat: 'USD',
        market: 'USDC',
      },
      EURC: {
        code: 'EURC',
        issuer: 'GB3Q6QDZYTHWT7E5PVS3W7FUT5GVAFC5KSZFFLPU25GO7VTC3NM2ZTVO',
        fiat: 'EUR',
        market: 'EURC',
      },
      ...simulatedCoins(),
    },
    swapCoins: { ...swapOnlyCoins(), ...reserveCoins('testnet'), ...treasuryCoins('testnet') },
    cctp: {
      domain: 27,
      forwarder: 'CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ',
      irisUrl: 'https://iris-api-sandbox.circle.com',
    },
  }),
  mainnet: () => ({
    name: 'mainnet',
    passphrase: Networks.PUBLIC,
    horizonUrl: env('PAPPUS_MAINNET_HORIZON_URL') ?? 'https://horizon.stellar.org',
    rpcUrl: env('PAPPUS_MAINNET_RPC_URL') ?? 'https://mainnet.sorobanrpc.com',
    explorerUrl: 'https://stellar.expert/explorer/public',
    oracles: {
      fx: 'CBKGPWGKSKZF52CFHMTRR23TBWTPMRDIYZ4O2P5VS65BMHYH4DXMCJZC',
      market: 'CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN',
      dex: 'CALI2BYU2JE6WVRUFYTS6MSBNEHGJ35P4AVCZYF3B6QOE3QKOB2PLE6M',
    },
    oracleBase: 'USD',
    guardContract: env('PAPPUS_MAINNET_GUARD') ?? deployment('mainnet').guard?.contract ?? null,
    accountWasmHash: env('PAPPUS_MAINNET_ACCOUNT_WASM') ?? deployment('mainnet').wasm?.pq_account ?? null,
    previousAccountWasm: (deployment('mainnet').pq_account_previous ?? []).flatMap((p) => (p.wasm ? [p.wasm] : [])),
    // Rate locks are derivatives: no mainnet contract until they're offered under a licence.
    hedgeContract: null,
    // Swaps against simulated coins are testnet-only; mainnet pools need real anchor inventory.
    swapPools: {},
    reserves: {},
    swapRouter: null,
    swapCoins: {},
    stablecoins: {
      USDC: {
        code: 'USDC',
        issuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
        fiat: 'USD',
        market: 'USDC',
      },
      EURC: {
        code: 'EURC',
        issuer: 'GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2',
        fiat: 'EUR',
        market: 'EURC',
        dex: 'CDTKPWPLOURQA2SGTKTUQOWRCBZEORB4BWBOMJ3D3ZTQQSGE5F6JBQLV',
        limits: { maxBasisBps: 100, maxJumpBps: 100 },
      },
      // Local-currency coins with a live cash-out anchor (checked 2026-12-26).
      ARS: {
        code: 'ARS',
        issuer: 'GCYE7C77EB5AWAA25R5XMWNI2EDOKTTFTTPZKM2SR5DI4B4WFD52DARS',
        fiat: 'ARS',
        market: null,
        // The ARS token trades about 9% from the official rate (checked 2026-12-26), so the
        // reference is its Stellar DEX price, kept within 12% of the official rate. The order
        // book's spread is about 3%, so the default tolerance covers half of it.
        dex: 'CCD6H4LBTHAPY3NGEE6TLLRUSPJGX4K5XI2J6E4MUNDB5TNXEKC23H5B',
        limits: { maxBasisBps: 1200, maxJumpBps: 300 },
        toleranceBps: 200,
        anchor: { name: 'Anclap', country: 'Argentina', sep24: 'https://api.anclap.com/transfer24', homeDomain: 'anclap.com', payout: 'Argentine bank transfer' },
      },
      PEN: {
        code: 'PEN',
        issuer: 'GA4TDPNUCZPTOHB3TKUYMDCRVATXKEADH7ZEYEBWJKQKE2UBFCYNBPEN',
        fiat: 'PEN',
        market: null,
        anchor: { name: 'Anclap', country: 'Peru', sep24: 'https://api.anclap.com/transfer24', homeDomain: 'anclap.com', payout: 'Peruvian bank transfer' },
      },
      NGNC: {
        code: 'NGNC',
        issuer: 'GASBV6W7GGED66MXEVC7YZHTWWYMSVYEY35USF2HJZBLABLYIFQGXZY6',
        fiat: 'NGN',
        market: null,
        anchor: { name: 'Link', country: 'Nigeria', sep24: 'https://anchor.ngnc.online/sep24', homeDomain: 'ngnc.online', payout: 'Nigerian bank transfer' },
      },
    },
    cctp: {
      domain: 27,
      forwarder: 'CBZL2IH7F6BIDAA3WBNXYKIXSATJGMSW7K5P5MJ6STX5RXN47TZJDF5T',
      irisUrl: 'https://iris-api.circle.com',
    },
  }),
};

/** The network's Treasury coin, if it has one. */
export function treasuryCoin(net: NetworkConfig): Stablecoin | undefined {
  return Object.values(net.swapCoins).find((c) => c.treasury);
}

export function isNetworkName(value: unknown): value is NetworkName {
  return value === 'testnet' || value === 'mainnet';
}

export function network(name: NetworkName): NetworkConfig {
  return NETWORKS[name]();
}

/** A pair's default tolerance: the larger of its coins' own defaults (a thin book needs more room), else the global default. */
export function defaultTolerance(from: Stablecoin, to: Stablecoin): number {
  const own = [from.toleranceBps, to.toleranceBps].filter((v): v is number => v !== undefined);
  return own.length ? Math.max(...own) : DEFAULT_TOLERANCE_BPS;
}
