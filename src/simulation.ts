// Testnet simulator: the three mainnet corridors rebuilt with test assets, so the whole
// remittance can be tried without real money.
//
// What is real: Stellar testnet transactions, the guard's floor, and the reference rate,
// which comes from Reflector's FX oracle on mainnet.
// What is simulated: the test assets (issued by Pappus, worth nothing), the order book
// (placed by a Pappus market maker, in one of three market conditions), and the bank payout.

import { createHash } from 'node:crypto';
import { Account, Asset, Keypair, Operation, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { SIMULATED_CORRIDORS, network, type NetworkConfig, type Stablecoin } from './config.ts';
import { PappusError } from './errors.ts';
import { fromStroops, parseStroops, toStroops } from './amount.ts';
import { BPS, RATE_SCALE, formatRate } from './guard.ts';
import { balanceOf, horizonGet, loadAccount } from './horizon.ts';
import { getReference } from './oracle.ts';
import { getQuote, quoteJson } from './quote.ts';
import { buildGuardedPathPayment, submitTransaction } from './payments.ts';
import { getCorridors } from './corridors.ts';
import { withLock } from './limits.ts';

export type Role = 'issuer' | 'maker' | 'sender' | 'anchor';
export type Scenario = 'healthy' | 'thin' | 'manipulated';

/** One price level of the simulated order book: how far under the reference, and how deep. */
export interface Tier {
  discountBps: number;
  depthUsdc: number;
}

export const SCENARIOS: Record<Scenario, { label: string; explain: string; tiers: Tier[] }> = {
  healthy: {
    label: 'Healthy market',
    explain: 'Deep liquidity a little under the reference rate. Payments settle.',
    tiers: [
      { discountBps: 10, depthUsdc: 2_000 },
      { discountBps: 35, depthUsdc: 8_000 },
    ],
  },
  thin: {
    label: 'Thin liquidity',
    explain: 'Only 60 USDC of good liquidity; past it, prices are 9% worse. Small payments settle, large ones are refused.',
    tiers: [
      { discountBps: 10, depthUsdc: 60 },
      { discountBps: 900, depthUsdc: 8_000 },
    ],
  },
  manipulated: {
    label: 'Manipulated market',
    explain: 'Someone has pushed the price 15% under the official rate. Every payment is refused.',
    tiers: [{ discountBps: 1_500, depthUsdc: 8_000 }],
  },
};

export const MAX_SIM_AMOUNT = 500n * 10_000_000n; // 500 USDC per simulated remittance

/** Simulator keys, derived from the relayer secret so a deployment needs only one secret. */
export function simKeys(secret = process.env.PAPPUS_RELAYER_SECRET?.trim()): Record<Role, Keypair> {
  if (!secret) throw new PappusError('RELAYER_UNAVAILABLE', 'the simulator needs PAPPUS_RELAYER_SECRET (testnet)', 503);
  const seed = Keypair.fromSecret(secret).rawSecretKey();
  const derive = (role: Role) => Keypair.fromRawEd25519Seed(createHash('sha256').update(`pappus-sim-v1:${role}:`).update(seed).digest());
  return { issuer: derive('issuer'), maker: derive('maker'), sender: derive('sender'), anchor: derive('anchor') };
}

// --- Order book maths (pure) ------------------------------------------------------

/** Local units one USDC buys at a tier, scaled by RATE_SCALE. */
const tierRate = (reference: bigint, discountBps: number) => (reference * (BPS - BigInt(discountBps))) / BPS;

/**
 * Sell offers for the market maker: selling the local coin for USDC. `amount` is in
 * stroops of the local coin; `price` is USDC per local unit, as Stellar expects
 * (units of the buying asset per unit of the selling asset).
 */
export function offersFor(reference: bigint, tiers: Tier[]): Array<{ amount: bigint; price: string }> {
  return tiers.map((tier) => {
    const rate = tierRate(reference, tier.discountBps);
    return {
      amount: (BigInt(tier.depthUsdc) * 10_000_000n * rate) / RATE_SCALE,
      price: (Number(RATE_SCALE) / Number(rate)).toPrecision(12),
    };
  });
}

/** Reads the book back: each offer's discount to the reference and its depth in USDC. */
export function tiersFromOffers(reference: bigint, offers: Array<{ amount: string; price: string }>): Tier[] {
  const ref = Number(reference) / Number(RATE_SCALE);
  return offers
    .map((o) => {
      const localPerUsdc = 1 / Number(o.price);
      return {
        discountBps: Math.round((1 - localPerUsdc / ref) * 10_000),
        depthUsdc: Math.round(Number(o.amount) / localPerUsdc),
      };
    })
    .sort((a, b) => a.discountBps - b.discountBps);
}

/** Names the market condition the book is in. */
export function classify(tiers: Tier[]): Scenario | 'empty' {
  if (tiers.length === 0 || tiers.every((t) => t.depthUsdc < 1)) return 'empty';
  if (tiers[0].discountBps >= 1_000) return 'manipulated';
  if (tiers[0].depthUsdc < 500) return 'thin';
  return 'healthy';
}

// --- Chain access -------------------------------------------------------------------

interface HorizonOffer {
  id: string;
  amount: string;
  price: string;
  price_r: { n: number; d: number };
  selling: { asset_type: string; asset_code?: string; asset_issuer?: string };
}

function testnet(): NetworkConfig {
  return network('testnet');
}

export function simulatedCoin(net: NetworkConfig, code: unknown): Stablecoin {
  const coin = net.stablecoins[String(code ?? '')];
  if (!coin?.simulated) {
    const codes = Object.values(net.stablecoins).filter((c) => c.simulated).map((c) => c.code);
    if (codes.length === 0) throw new PappusError('SIMULATOR_NOT_SET_UP', 'run npm run sim:setup to issue the test assets', 503);
    throw new PappusError('UNSUPPORTED_ASSET', `corridor must be one of: ${codes.join(', ')}`);
  }
  return coin;
}

async function makerOffers(net: NetworkConfig, maker: string, coin: Stablecoin): Promise<HorizonOffer[]> {
  const body = await horizonGet<{ _embedded: { records: HorizonOffer[] } }>(net, `/accounts/${maker}/offers`, { limit: '200' });
  return (body?._embedded.records ?? []).filter((o) => o.selling.asset_code === coin.code && o.selling.asset_issuer === coin.issuer);
}

async function submitSigned(net: NetworkConfig, tx: Transaction, signer: Keypair) {
  tx.sign(signer);
  return submitTransaction({ network: net.name, xdr: tx.toXDR() });
}

async function builderFor(net: NetworkConfig, account: string) {
  const info = await loadAccount(net, account);
  if (!info) throw new PappusError('SIMULATOR_NOT_SET_UP', `${account} is not funded; run npm run sim:setup`, 503);
  return { info, builder: new TransactionBuilder(new Account(account, info.sequence), { fee: '10000', networkPassphrase: net.passphrase }) };
}

async function referenceRate(net: NetworkConfig, coin: Stablecoin): Promise<bigint> {
  const ref = await getReference(net, net.stablecoins.USDC, coin);
  if (!ref.reference) throw new PappusError('NO_REFERENCE', ref.error?.message ?? 'no reference rate', 503);
  return ref.reference.rate;
}

let stateCache: { at: number; value: unknown } | null = null;

/** Puts the maker's order book for one corridor into a market condition. */
export async function setMarket(input: { corridor?: unknown; scenario?: unknown }) {
  const net = testnet();
  const coin = simulatedCoin(net, input.corridor);
  const scenario = String(input.scenario ?? '') as Scenario;
  if (!(scenario in SCENARIOS)) throw new PappusError('INVALID_SCENARIO', `scenario must be one of: ${Object.keys(SCENARIOS).join(', ')}`);
  const { maker } = simKeys();
  const usdc = net.stablecoins.USDC;

  return withLock(`sim:${maker.publicKey()}`, async () => {
    const [reference, existing, { builder }] = await Promise.all([
      referenceRate(net, coin),
      makerOffers(net, maker.publicKey(), coin),
      builderFor(net, maker.publicKey()),
    ]);
    const selling = new Asset(coin.code, coin.issuer);
    const buying = new Asset(usdc.code, usdc.issuer);
    for (const offer of existing) {
      builder.addOperation(Operation.manageSellOffer({ selling, buying, amount: '0', price: offer.price_r, offerId: offer.id }));
    }
    for (const offer of offersFor(reference, SCENARIOS[scenario].tiers)) {
      builder.addOperation(Operation.manageSellOffer({ selling, buying, amount: fromStroops(offer.amount), price: offer.price }));
    }
    const result = await submitSigned(net, builder.setTimeout(60).build(), maker);
    stateCache = null;
    return { corridor: coin.code, scenario, label: SCENARIOS[scenario].label, hash: result.hash, explorer: result.explorer };
  });
}

/** Each corridor's market condition, read back from the chain, plus the simulator accounts. */
export async function getSimulation() {
  if (stateCache && Date.now() - stateCache.at < 15_000) return stateCache.value;
  const net = testnet();
  const keys = simKeys();
  const coins = Object.values(net.stablecoins).filter((c) => c.simulated);
  if (coins.length === 0) throw new PappusError('SIMULATOR_NOT_SET_UP', 'run npm run sim:setup to issue the test assets', 503);
  const sender = await loadAccount(net, keys.sender.publicKey());

  const corridors = await Promise.all(
    coins.map(async (coin) => {
      const meta = SIMULATED_CORRIDORS.find((c) => c.code === coin.code);
      try {
        const [reference, offers] = await Promise.all([referenceRate(net, coin), makerOffers(net, keys.maker.publicKey(), coin)]);
        const tiers = tiersFromOffers(reference, offers);
        return {
          corridor: coin.code,
          country: meta?.country ?? coin.code,
          currency: meta?.currency ?? coin.fiat,
          asset: { code: coin.code, issuer: coin.issuer },
          referencePerUsd: formatRate(reference),
          scenario: classify(tiers),
          book: tiers,
          error: null,
        };
      } catch (error) {
        return {
          corridor: coin.code,
          country: meta?.country ?? coin.code,
          currency: meta?.currency ?? coin.fiat,
          asset: { code: coin.code, issuer: coin.issuer },
          referencePerUsd: null,
          scenario: 'unknown',
          book: [],
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }),
  );

  const value = {
    network: 'testnet',
    simulated: 'Test assets, order book and bank payout are simulated. Transactions, the floor and the reference rate (Reflector FX on mainnet) are real.',
    scenarios: Object.fromEntries(Object.entries(SCENARIOS).map(([k, s]) => [k, { label: s.label, explain: s.explain }])),
    corridors,
    accounts: {
      issuer: keys.issuer.publicKey(),
      maker: keys.maker.publicKey(),
      sender: keys.sender.publicKey(),
      anchor: keys.anchor.publicKey(),
    },
    senderUsdc: sender ? fromStroops(balanceOf(sender, net.stablecoins.USDC) ?? 0n) : '0',
    explorer: net.explorerUrl,
  };
  stateCache = { at: Date.now(), value };
  return value;
}

/** Moves the maker's USDC back to the sender, so the simulator keeps running on a fixed budget. */
async function recycle(net: NetworkConfig, keys: Record<Role, Keypair>, needed: bigint) {
  const usdc = net.stablecoins.USDC;
  const sender = await loadAccount(net, keys.sender.publicKey());
  const have = sender ? (balanceOf(sender, usdc) ?? 0n) : 0n;
  if (have >= needed) return;
  await withLock(`sim:${keys.maker.publicKey()}`, async () => {
    const { info, builder } = await builderFor(net, keys.maker.publicKey());
    const makerUsdc = balanceOf(info, usdc) ?? 0n;
    if (makerUsdc <= 0n) return;
    builder.addOperation(Operation.payment({ destination: keys.sender.publicKey(), asset: new Asset(usdc.code, usdc.issuer), amount: fromStroops(makerUsdc) }));
    await submitSigned(net, builder.setTimeout(60).build(), keys.maker);
  });
  const after = await loadAccount(net, keys.sender.publicKey());
  if ((after ? (balanceOf(after, usdc) ?? 0n) : 0n) < needed) {
    throw new PappusError('SIMULATOR_FUNDS_LOW', 'the simulator sender is out of test USDC; run npm run sim:setup', 503);
  }
}

/** Fees the real anchor publishes for this corridor, used to model the simulated payout. */
async function payoutTerms(code: string) {
  const fiat = SIMULATED_CORRIDORS.find((c) => c.code === code)?.fiat;
  try {
    type Live = { corridors: Array<{ currency: string; cashOut: { anchor: string; feeFixed: string | null; feePercent: number | null } }> };
    const live = (await Promise.race([
      getCorridors({ network: 'mainnet' }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 8_000)),
    ])) as Live | null;
    const corridor = live?.corridors.find((c) => c.currency === fiat);
    if (corridor) return { modelledOn: corridor.cashOut.anchor, feeFixed: corridor.cashOut.feeFixed, feePercent: corridor.cashOut.feePercent };
  } catch {
    // fall through: the payout is still shown, without a fee model
  }
  return { modelledOn: null, feeFixed: null, feePercent: null };
}

/** The payout fee in stroops: fixed fee plus a percentage (to 4 decimal places) of what arrived, rounded down. */
export function payoutFee(received: bigint, feeFixed: string | null, feePercent: number | null): bigint | null {
  if (feeFixed === null && feePercent === null) return null;
  const fixed = feeFixed === null ? 0n : parseStroops(feeFixed);
  const percentE4 = BigInt(Math.round((feePercent ?? 0) * 10_000)); // percent × 10^4
  return fixed + (received * percentE4) / 1_000_000n;
}

/**
 * A remittance through the simulator: a guarded USDC -> local coin payment on testnet
 * from the simulator's sender to its test anchor, then a simulated bank payout.
 * A refused quote is still submitted with its floor, so the network's refusal is on record.
 */
export async function runRemittance(input: { corridor?: unknown; amount?: unknown }) {
  const net = testnet();
  const coin = simulatedCoin(net, input.corridor);
  if (typeof input.amount !== 'string') throw new PappusError('INVALID_AMOUNT', 'amount must be a decimal string');
  const amountIn = toStroops(input.amount);
  if (amountIn > MAX_SIM_AMOUNT) throw new PappusError('INVALID_AMOUNT', 'the simulator sends at most 500 USDC at a time');
  const keys = simKeys();
  const usdc = net.stablecoins.USDC;
  const meta = SIMULATED_CORRIDORS.find((c) => c.code === coin.code);

  const quote = await getQuote({ network: 'testnet', from: 'USDC', to: coin.code, amount: input.amount }, { safeSize: false });
  const route = quote.best ?? quote.routes[0] ?? null;
  const base = { corridor: coin.code, country: meta?.country ?? coin.code, quote: quoteJson(quote) };
  if (!route || quote.minOut === null) {
    return { ...base, payment: { outcome: 'not_sent', reason: quote.reason }, payout: null };
  }

  await recycle(net, keys, amountIn);
  const payment = await withLock(`sim:${keys.sender.publicKey()}`, async () => {
    const { info } = await builderFor(net, keys.sender.publicKey());
    const tx = buildGuardedPathPayment(net, {
      source: keys.sender.publicKey(),
      sequence: info.sequence,
      destination: keys.anchor.publicKey(),
      from: usdc,
      to: coin,
      amountIn,
      destMin: quote.minOut!,
      path: route.path,
      memo: 'pappus simulator',
    });
    try {
      const sent = await submitSigned(net, tx, keys.sender);
      return { outcome: 'settled' as const, hash: sent.hash, explorer: sent.explorer, resultCodes: null };
    } catch (error) {
      if (error instanceof PappusError && error.code === 'TRANSACTION_FAILED') {
        const details = error.details as { hash: string; explorer: string; resultCodes: unknown };
        return { outcome: 'refused' as const, hash: details.hash, explorer: details.explorer, resultCodes: details.resultCodes, reason: error.message };
      }
      throw error;
    }
  });
  stateCache = null;

  if (payment.outcome !== 'settled') {
    return { ...base, payment: { ...payment, destMin: fromStroops(quote.minOut) }, payout: null };
  }

  const ops = await horizonGet<{ _embedded: { records: Array<{ type: string; amount?: string }> } }>(net, `/transactions/${payment.hash}/operations`);
  const delivered = ops?._embedded.records.find((r) => r.type === 'path_payment_strict_send')?.amount ?? null;
  const terms = await payoutTerms(coin.code);
  const received = delivered === null ? null : parseStroops(delivered);
  const fee = received === null ? null : payoutFee(received, terms.feeFixed, terms.feePercent);

  return {
    ...base,
    payment: { ...payment, destMin: fromStroops(quote.minOut), delivered },
    payout: {
      simulated: true,
      anchor: 'Pappus test anchor',
      modelledOn: terms.modelledOn,
      method: `${meta?.country ?? ''} bank transfer`.trim(),
      received: delivered,
      fee: fee === null ? null : fromStroops(fee),
      toBank: received === null || fee === null ? delivered : fromStroops(received > fee ? received - fee : 0n),
      currency: meta?.fiat ?? coin.fiat,
      reference: `SIM-${payment.hash.slice(0, 10).toUpperCase()}`,
      note: 'Simulated payout: no bank transfer happens and the test asset has no value.',
    },
  };
}
