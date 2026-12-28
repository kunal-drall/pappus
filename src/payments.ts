import { publicOrigin } from './context.ts';
import {
  Account,
  Asset,
  Memo,
  Operation,
  StrKey,
  TransactionBuilder,
  type Transaction,
  xdr,
} from '@stellar/stellar-sdk';
import type { NetworkConfig, Stablecoin } from './config.ts';
import { isNetworkName, network } from './config.ts';
import { PappusError } from './errors.ts';
import { fromStroops, toStroops } from './amount.ts';
import { balanceOf, loadAccount, stellarDexRoutes, type PathAsset } from './horizon.ts';
import { getQuote, quoteJson, splitFee, type QuoteInput } from './quote.ts';
import { readQuote, type LockedQuote } from './tokens.ts';

export interface PaymentInput extends QuoteInput {
  /** A quote id from POST /v1/quotes: the payment uses the floor that quote locked. */
  quoteId?: unknown;
  source?: unknown;
  destination?: unknown;
  memo?: unknown;
  /** Account that receives the integrator fee; required when feeBps > 0. */
  feeAccount?: unknown;
}

const TX_TIMEOUT_SEC = 120;
const MAX_FEE_STROOPS = '10000'; // 0.001 XLM

const toAsset = (p: PathAsset) => (p.issuer === null ? Asset.native() : new Asset(p.code, p.issuer));

export interface GuardedPathPayment {
  source: string;
  sequence: string;
  destination: string;
  from: Stablecoin;
  to: Stablecoin;
  /** Amount converted by the path payment (after any integrator fee). */
  amountIn: bigint;
  /** Integrator fee paid in `from`, in the same transaction. */
  fee?: { account: string; amount: bigint };
  /** The guard's floor. The network rejects the payment if it would deliver less. */
  destMin: bigint;
  path: PathAsset[];
  memo?: string;
}

/**
 * A path payment whose `destMin` is the guard's floor. This is what makes the
 * guard binding: Stellar itself fails the payment (op_under_dest_min) rather
 * than settle below the oracle reference minus the tolerance.
 */
export function buildGuardedPathPayment(net: NetworkConfig, p: GuardedPathPayment): Transaction {
  const builder = new TransactionBuilder(new Account(p.source, p.sequence), {
    fee: MAX_FEE_STROOPS,
    networkPassphrase: net.passphrase,
  });
  if (p.fee && p.fee.amount > 0n) {
    // Same transaction as the conversion: either both happen or neither does.
    builder.addOperation(
      Operation.payment({
        destination: p.fee.account,
        asset: new Asset(p.from.code, p.from.issuer),
        amount: fromStroops(p.fee.amount),
      }),
    );
  }
  builder
    .addOperation(
      Operation.pathPaymentStrictSend({
        sendAsset: new Asset(p.from.code, p.from.issuer),
        sendAmount: fromStroops(p.amountIn),
        destination: p.destination,
        destAsset: new Asset(p.to.code, p.to.issuer),
        destMin: fromStroops(p.destMin),
        path: p.path.map(toAsset),
      }),
    )
    .setTimeout(TX_TIMEOUT_SEC);
  if (p.memo) builder.addMemo(Memo.text(p.memo));
  return builder.build();
}

export interface GuardedStrictReceive {
  source: string;
  sequence: string;
  destination: string;
  from: Stablecoin;
  to: Stablecoin;
  /** Exactly what the destination receives. */
  amountOut: bigint;
  /** The most the payment may spend. The network rejects it (op_over_source_max) rather than spend more. */
  sendMax: bigint;
  path: PathAsset[];
}

/** A path payment that delivers an exact amount and spends no more than `sendMax`: the floor turned around. */
export function buildGuardedStrictReceive(net: NetworkConfig, p: GuardedStrictReceive): Transaction {
  return new TransactionBuilder(new Account(p.source, p.sequence), { fee: MAX_FEE_STROOPS, networkPassphrase: net.passphrase })
    .addOperation(
      Operation.pathPaymentStrictReceive({
        sendAsset: new Asset(p.from.code, p.from.issuer),
        sendMax: fromStroops(p.sendMax),
        destination: p.destination,
        destAsset: new Asset(p.to.code, p.to.issuer),
        destAmount: fromStroops(p.amountOut),
        path: p.path.map(toAsset),
      }),
    )
    .setTimeout(TX_TIMEOUT_SEC)
    .build();
}

function requireAccountId(value: unknown, field: string, allowMuxed: boolean): string {
  const id = typeof value === 'string' ? value.trim() : '';
  const valid = StrKey.isValidEd25519PublicKey(id) || (allowMuxed && StrKey.isValidMed25519PublicKey(id));
  if (!valid) {
    throw new PappusError('INVALID_ACCOUNT', `${field} must be a Stellar account (G...${allowMuxed ? ' or M...' : ''})`);
  }
  return id;
}

/** Quote, check both accounts, and return an unsigned transaction for the sender to sign. */
export async function buildPayment(input: PaymentInput) {
  const source = requireAccountId(input.source, 'source', false);
  const destination = requireAccountId(input.destination ?? input.source, 'destination', true);
  const memo = input.memo === undefined ? undefined : String(input.memo);
  const locked = input.quoteId === undefined ? null : readQuote(input.quoteId);
  const wantsFee = (locked ? locked.feeBps : Number(input.feeBps ?? 0)) > 0;
  const feeAccount = wantsFee ? requireAccountId(input.feeAccount, 'feeAccount', false) : null;
  if (memo !== undefined && Buffer.byteLength(memo, 'utf8') > 28) {
    throw new PappusError('INVALID_MEMO', 'memo must be at most 28 bytes');
  }

  let quote: ResolvedQuote;
  try {
    quote = await resolveQuote(input, locked);
  } catch (error) {
    // The order book can't pay the floor: pay through the pools instead, where there are any.
    const viaPools = locked || memo !== undefined || wantsFee ? null : await poolFallback(input, source, destination, error);
    if (viaPools) return viaPools;
    throw error;
  }
  const { net, from, to } = quote;
  const sender = await loadAccount(net, source);
  if (!sender) throw new PappusError('SOURCE_NOT_FOUND', `${source} does not exist on ${net.name}`, 404);
  const balance = balanceOf(sender, from);
  if (balance === null) throw new PappusError('SOURCE_NO_TRUSTLINE', `${source} has no ${from.code} trustline`, 422);
  if (balance < quote.amountIn) {
    throw new PappusError(
      'INSUFFICIENT_BALANCE',
      `${source} holds ${fromStroops(balance)} ${from.code}, needs ${fromStroops(quote.amountIn)}`,
      422,
    );
  }

  if (feeAccount && quote.fee > 0n && feeAccount !== from.issuer) {
    const collector = feeAccount === source ? sender : await loadAccount(net, feeAccount);
    if (!collector || balanceOf(collector, from) === null) {
      throw new PappusError('FEE_ACCOUNT_NO_TRUSTLINE', `${feeAccount} must exist and hold a ${from.code} trustline`, 422);
    }
  }

  if (StrKey.isValidEd25519PublicKey(destination) && destination !== to.issuer) {
    const receiver = destination === source ? sender : await loadAccount(net, destination);
    if (!receiver) throw new PappusError('DESTINATION_NOT_FOUND', `${destination} does not exist on ${net.name}`, 422);
    if (balanceOf(receiver, to) === null) {
      throw new PappusError('DESTINATION_NO_TRUSTLINE', `${destination} has no ${to.code} trustline`, 422);
    }
  }

  const tx = buildGuardedPathPayment(net, {
    source,
    sequence: sender.sequence,
    destination,
    from,
    to,
    amountIn: quote.netIn,
    fee: feeAccount ? { account: feeAccount, amount: quote.fee } : undefined,
    destMin: quote.minOut,
    path: quote.best.path,
    memo,
  });

  return {
    network: net.name,
    networkPassphrase: net.passphrase,
    xdr: tx.toXDR(),
    hash: Buffer.from(tx.hash()).toString('hex'),
    destMin: fromStroops(quote.minOut),
    expectedOut: fromStroops(quote.best.amountOut),
    expiresAt: new Date(Number(tx.timeBounds?.maxTime ?? 0) * 1000).toISOString(),
    quoteId: quote.id,
    quote: quote.json,
    next: 'Sign the xdr with the source account, then POST it to /v1/transactions.',
  };
}

/** The guard's verdicts that the pools can answer: the order book has no route, or none at the floor. */
const POOL_FALLBACK = new Set(['NO_ROUTE', 'NO_SAFE_ROUTE']);

/**
 * The guard's floor, if this refused payment may go through the pools instead: a no-route or
 * below-the-floor verdict with a reference (so there is a floor), on testnet, to a G account.
 */
export function fallbackFloor(input: { network?: unknown }, destination: string, error: unknown): bigint | null {
  if (!(error instanceof PappusError) || !POOL_FALLBACK.has(error.code)) return null;
  if ((input.network ?? 'mainnet') !== 'testnet' || !StrKey.isValidEd25519PublicKey(destination)) return null;
  const minOut = (error.details as { minOut?: unknown } | undefined)?.minOut;
  return typeof minOut === 'string' ? toStroops(minOut) : null;
}

/** The slippage, in percent with two decimals, that keeps the router's minimum at or above the floor: up to 0.5%. Null if the pools pay under it. */
export function fallbackSlippage(out: bigint, floor: bigint): string | null {
  if (out <= 0n || out < floor) return null;
  const roomBps = Number(((out - floor) * 10_000n) / out);
  return (Math.min(50, roomBps) / 100).toFixed(2);
}

/**
 * When the guard refuses a payment because the order book can't pay its floor, the same
 * payment through the FX Pools, which fill at the oracle's rate less their spread whatever
 * the book. The guard's floor still holds: the pools must quote at or above it, and it is
 * the least the router may deliver. Testnet, where the pools are; no memo or integrator
 * fee, which a contract call can't carry. Null when the pools can't take it either.
 */
async function poolFallback(input: PaymentInput, source: string, destination: string, error: unknown) {
  const floor = fallbackFloor(input, destination, error);
  if (floor === null || !(error instanceof PappusError)) return null;
  const { buildSwap, quoteSwap } = await import('./swap.ts');
  const terms = { network: 'testnet', sell: input.from, buy: input.to, amount: input.amount, venue: 'fx_pool' };
  try {
    const pools = await quoteSwap(terms);
    const out = toStroops(pools.buy.amount);
    const slippage = fallbackSlippage(out, floor);
    if (slippage === null) return null;
    const built = await buildSwap({ ...terms, account: source, to: destination === source ? undefined : destination, maxSlippagePercent: slippage });
    const net = network('testnet');
    const tx = TransactionBuilder.fromXDR(built.xdr, net.passphrase) as Transaction;
    return {
      network: net.name,
      networkPassphrase: net.passphrase,
      xdr: built.xdr,
      hash: Buffer.from(tx.hash()).toString('hex'),
      venue: 'fx_pool' as const,
      contract: built.contract,
      destMin: built.minReceived.amount,
      expectedOut: built.buy.amount,
      expiresAt: new Date(Number(tx.timeBounds?.maxTime ?? 0) * 1000).toISOString(),
      quoteId: null,
      quote: error.details ?? null,
      fallback: {
        reason: error.code,
        message: `${error.message}. The FX Pools pay ${fromStroops(out)} ${built.buy.asset} at the oracle's rate, so this pays through them; the floor still holds.`,
      },
      next: 'Sign the xdr with the source account, then POST it to /v1/transactions.',
    };
  } catch {
    return null;
  }
}

interface ResolvedQuote {
  net: NetworkConfig;
  from: Stablecoin;
  to: Stablecoin;
  amountIn: bigint;
  fee: bigint;
  netIn: bigint;
  minOut: bigint;
  best: { amountOut: bigint; path: PathAsset[] };
  id: string | null;
  json: unknown;
}

/**
 * The quote a payment is built from. With a quoteId the floor is the one that quote
 * locked, and only the route is looked up again; otherwise a fresh quote is taken.
 */
async function resolveQuote(input: PaymentInput, locked: LockedQuote | null): Promise<ResolvedQuote> {
  if (locked) {
    if (!isNetworkName(locked.network)) throw new PappusError('INVALID_QUOTE', 'quote names an unknown network');
    const net = network(locked.network);
    const from = net.stablecoins[locked.from];
    const to = net.stablecoins[locked.to];
    if (!from || !to) throw new PappusError('INVALID_QUOTE', 'quote names an asset this server no longer supports');
    const { fee, netIn } = splitFee(locked.amountIn, locked.feeBps);
    const routes = await stellarDexRoutes(net, from, to, netIn);
    const best = routes.filter((r) => r.amountOut >= locked.minOut).sort((a, b) => (a.amountOut > b.amountOut ? -1 : 1))[0];
    if (!best) {
      throw new PappusError(
        'NO_SAFE_ROUTE',
        `the market moved since the quote: no route pays the locked floor of ${fromStroops(locked.minOut)} ${to.code} now; request a new quote`,
        422,
      );
    }
    return { net, from, to, amountIn: locked.amountIn, fee, netIn, minOut: locked.minOut, best, id: String(input.quoteId), json: null };
  }

  const quote = await getQuote(input);
  if (quote.verdict !== 'ok' || !quote.best || quote.minOut === null) {
    throw new PappusError(quote.verdict.toUpperCase(), quote.reason ?? 'no route passes the price guard', 422, quoteJson(quote));
  }
  return { ...quote, minOut: quote.minOut, best: quote.best, json: quoteJson(quote) };
}

interface HorizonSubmitError {
  extras?: { result_codes?: { transaction?: string; operations?: string[] } };
}

const OPERATION_HINTS: Record<string, string> = {
  op_under_dest_min: 'the network refused to settle below the guard floor; nothing was exchanged',
  op_too_few_offers: 'no liquidity on the route any more; request a new quote',
  op_underfunded: 'the source does not hold enough of the asset it is sending',
  op_no_trust: 'the destination has no trustline for the asset',
};

/** Submit a signed transaction through Horizon. Works for classic and Soroban transactions. */
export async function submitTransaction(input: { network?: unknown; xdr?: unknown }) {
  const netName = input.network ?? 'testnet';
  if (!isNetworkName(netName)) throw new PappusError('INVALID_NETWORK', 'network must be "testnet" or "mainnet"');
  if (typeof input.xdr !== 'string' || input.xdr.length === 0) throw new PappusError('INVALID_XDR', 'xdr is required');
  const net = network(netName);

  let hash: string;
  try {
    hash = Buffer.from(TransactionBuilder.fromXDR(input.xdr, net.passphrase).hash()).toString('hex');
  } catch {
    throw new PappusError('INVALID_XDR', `xdr is not a ${net.name} transaction envelope`);
  }

  const response = await fetch(new URL('/transactions', net.horizonUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({ tx: input.xdr }),
  });
  const body = (await response.json().catch(() => ({}))) as { ledger?: number; successful?: boolean } & HorizonSubmitError;
  const explorer = `${net.explorerUrl}/tx/${hash}`;
  if (response.ok) return { network: net.name, hash, ledger: body.ledger, successful: true, explorer };

  // Horizon gave up waiting (504) or failed without judging the transaction: it may
  // still be applied, so the caller must look it up before sending it again.
  if (response.status >= 500 || !body.extras?.result_codes) {
    throw new PappusError(
      'SUBMISSION_PENDING',
      'the network did not confirm the transaction in time; it may still be applied. Check GET /v1/transactions/{hash} before sending it again',
      504,
      { hash, explorer },
    );
  }

  const codes = body.extras?.result_codes;
  const opCode = codes?.operations?.find((c) => c !== 'op_success');
  throw new PappusError('TRANSACTION_FAILED', OPERATION_HINTS[opCode ?? ''] ?? 'the network rejected the transaction', 422, {
    hash,
    explorer,
    resultCodes: codes ?? null,
  });
}

/** The envelope's upper time bound in ms (the inner transaction's, for a fee bump), or null if it has none or can't be read. */
export function envelopeExpiry(netName: unknown, xdr: unknown): number | null {
  if (!isNetworkName(netName) || typeof xdr !== 'string') return null;
  try {
    const parsed = TransactionBuilder.fromXDR(xdr, network(netName).passphrase);
    const tx = 'innerTransaction' in parsed ? parsed.innerTransaction : parsed;
    const max = Number(tx.timeBounds?.maxTime ?? 0);
    return max > 0 ? max * 1000 : null;
  } catch {
    return null;
  }
}

export async function getTransaction(netName: unknown, hash: string) {
  if (!isNetworkName(netName)) throw new PappusError('INVALID_NETWORK', 'network must be "testnet" or "mainnet"');
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new PappusError('INVALID_HASH', 'hash must be 64 hex characters');
  const net = network(netName);
  const response = await fetch(new URL(`/transactions/${hash}`, net.horizonUrl));
  if (response.status === 404) throw new PappusError('NOT_FOUND', `no transaction ${hash} on ${net.name}`, 404);
  // A rate limit or an outage is not an answer about the transaction.
  if (!response.ok) throw new PappusError('UPSTREAM_UNAVAILABLE', `Horizon answered ${response.status}; retry shortly`, 502, { retryAfterSec: 5 });
  const tx = (await response.json()) as HorizonTransaction;
  let payment: PaymentSummary | null = null;
  try {
    payment = summarizePayment(net, tx);
  } catch {
    // not a payment Pappus can describe; the rest of the record still stands
  }
  return {
    network: net.name,
    hash,
    successful: tx.successful,
    ledger: tx.ledger,
    createdAt: tx.created_at,
    feeCharged: tx.fee_charged,
    memo: tx.memo ?? null,
    payment,
    explorer: `${net.explorerUrl}/tx/${hash}`,
    receipt: `${publicOrigin()}/t/${hash}?network=${net.name}`,
  };
}

interface HorizonTransaction {
  successful: boolean;
  ledger: number;
  created_at: string;
  fee_charged: string;
  memo?: string;
  source_account: string;
  envelope_xdr: string;
  result_xdr: string;
}

/** What a guarded payment asked for and what happened, read from the transaction itself. */
export interface PaymentSummary {
  from: string;
  to: string;
  sent: { amount: string; asset: string };
  /** The guard floor: the least the payment could deliver (destMin). */
  floor: { amount: string; asset: string };
  /** What arrived; null if the payment was refused. */
  delivered: string | null;
  /** An integrator fee paid in the same transaction, if any. */
  fee: { amount: string; asset: string; to: string } | null;
  outcome: 'settled' | 'refused';
  /** The operation's result code, e.g. "under_destmin" when the market couldn't pay the floor. */
  resultCode: string | null;
}

const assetCode = (a: { code?: string; isNative?: () => boolean }) => (a.isNative?.() ? 'XLM' : (a.code ?? 'XLM'));

/** Reads a path payment (strict send) out of a transaction's envelope and result. Throws if there is none. */
export function summarizePayment(net: NetworkConfig, tx: HorizonTransaction): PaymentSummary {
  const parsed = TransactionBuilder.fromXDR(tx.envelope_xdr, net.passphrase);
  const inner = 'innerTransaction' in parsed ? parsed.innerTransaction : parsed;
  const index = inner.operations.findIndex((op) => op.type === 'pathPaymentStrictSend');
  if (index < 0) throw new Error('no path payment');
  const op = inner.operations[index] as Operation.PathPaymentStrictSend;
  const feeOp = inner.operations.find((o, i) => i !== index && o.type === 'payment') as Operation.Payment | undefined;

  // The SDK's XDR objects serialize to plain JSON with snake_case arms, e.g.
  // { result: { tx_failed: [{ op_inner: { path_payment_strict_send: 'under_destmin' } }] } }.
  const result = JSON.parse(
    JSON.stringify(xdr.TransactionResult.fromXDR(tx.result_xdr, 'base64'), (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)),
  ) as { result: Record<string, unknown> | string };
  const arm = typeof result.result === 'string' ? null : (Object.values(result.result)[0] as unknown);
  const opResult = Array.isArray(arm)
    ? (arm[index] as { op_inner?: { path_payment_strict_send?: unknown } } | undefined)?.op_inner?.path_payment_strict_send
    : undefined;
  const success = opResult && typeof opResult === 'object' ? (opResult as { success?: { last?: { amount?: string } } }).success : undefined;
  const txCode = typeof result.result === 'string' ? result.result : Object.keys(result.result)[0];

  return {
    from: op.source ?? inner.source,
    to: op.destination,
    sent: { amount: op.sendAmount, asset: assetCode(op.sendAsset) },
    floor: { amount: op.destMin, asset: assetCode(op.destAsset) },
    delivered: tx.successful && success?.last?.amount ? fromStroops(BigInt(success.last.amount)) : null,
    fee: feeOp ? { amount: feeOp.amount, asset: assetCode(feeOp.asset), to: feeOp.destination } : null,
    outcome: tx.successful ? 'settled' : 'refused',
    resultCode: tx.successful ? null : typeof opResult === 'string' ? opResult : (txCode ?? null),
  };
}
