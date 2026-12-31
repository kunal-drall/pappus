// Paying a supplier from the Treasury coin, on testnet, end to end through the HTTP API:
//
// 1. A business holds 10 tUSDY, the test stand-in for Ondo's USDY, instead of idle dollars.
//    A supplier in São Paulo holds only reais.
// 2. Paid: the business asks to pay exactly 10 BRL and signs once. The FX Router sells the
//    tUSDY to the Treasury pool for dollars, at RedStone's USDY price as the FX Feed publishes
//    it, then the dollars to the real's pool, and the supplier receives the reais. The
//    business never holds dollars or reais.
// 3. Refused: the same payment, signed for 10.5 BRL from the same tUSDY. The two oracle rates
//    can't deliver that, so the router refuses it on-chain and nothing moves. (The floor is
//    raised after the quote, as a rate that moved before the signature would raise it.)
//
// The test coins go back to their issuer at the end. Writes deployments/testnet-treasury.json,
// which npm run verify checks.
//
//   npm run demo:treasury

import { writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { Account, Asset, Horizon, Keypair, Operation, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr, type Transaction } from '@stellar/stellar-sdk';
import { network, treasuryCoin } from '../src/config.ts';
import { simKeys } from '../src/simulation.ts';
import { startServer } from '../src/server.ts';

const net = network('testnet');
const horizon = new Horizon.Server(net.horizonUrl);
const soroban = new rpc.Server(net.rpcUrl);
const { issuer } = simKeys();
const coin = treasuryCoin(net);
if (!coin) throw new Error('no Treasury coin: run npm run deploy:treasury and npm run deploy:pool -- --currency tUSDY first');
const business = Keypair.random();
const supplier = Keypair.random();
const tusdy = new Asset(coin.code, coin.issuer);
const brl = new Asset('BRL', issuer.publicKey());
const record: Record<string, unknown> = { network: 'testnet', ranAt: new Date().toISOString(), business: business.publicKey(), supplier: supplier.publicKey() };

let base = '';
async function call(path: string, body?: unknown) {
  const res = await fetch(base + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  const json = (await res.json()) as Record<string, any>;
  if (!res.ok) throw new Error(`${path}: ${res.status} ${JSON.stringify(json.error)}`);
  return json;
}

async function classic(signer: Keypair, ops: xdr.Operation[]) {
  const tx = new TransactionBuilder(await horizon.loadAccount(signer.publicKey()), { fee: '10000', networkPassphrase: net.passphrase });
  ops.forEach((op) => tx.addOperation(op));
  const built = tx.setTimeout(60).build();
  built.sign(signer);
  return (await horizon.submitTransaction(built)).hash;
}

const balances = async (k: Keypair) =>
  Object.fromEntries((await horizon.loadAccount(k.publicKey())).balances.flatMap((b) => ('asset_code' in b ? [[b.asset_code, b.balance]] : []))) as Record<string, string>;

/** The contract error a failed call trapped with, read from its diagnostic events. */
function contractError(events: xdr.DiagnosticEvent[]): number | null {
  const native = (v: xdr.ScVal) => {
    try {
      return scValToNative(v) as unknown;
    } catch {
      return null;
    }
  };
  const find = (v: unknown): number | null => {
    if (!v || typeof v !== 'object') return null;
    const o = v as Record<string, unknown>;
    if (o.type === 'contract' && typeof o.code === 'number') return o.code;
    for (const child of Object.values(o)) {
      const code = find(child);
      if (code !== null) return code;
    }
    return null;
  };
  for (const e of events) {
    const body = (e.event.body as unknown as { v0: { topics: xdr.ScVal[]; data: xdr.ScVal } }).v0;
    const code = find(body.topics.map(native)) ?? find(native(body.data));
    if (code !== null) return code;
  }
  return null;
}

/** Sends a signed transaction straight to the RPC and waits for its outcome, success or failure. */
async function send(tx: Transaction): Promise<{ hash: string; status: string; result?: string }> {
  const sent = await soroban.sendTransaction(tx);
  if (sent.status === 'ERROR') throw new Error(`rejected before the ledger: ${JSON.stringify(sent.errorResult)}`);
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const got = await soroban.getTransaction(sent.hash);
    if (got.status !== rpc.Api.GetTransactionStatus.NOT_FOUND) {
      const failed = got.status === rpc.Api.GetTransactionStatus.FAILED;
      const code = failed ? contractError(got.diagnosticEventsXdr ?? []) : null;
      return { hash: sent.hash, status: got.status, result: code === null ? undefined : `Error(Contract, #${code})` };
    }
  }
  throw new Error(`${sent.hash} not on a ledger after a minute`);
}

/**
 * The same router call with a higher floor: `min_out` (the fifth argument) raised in the call and
 * in the business's authorization of it. Footprint and fees stay those of the original.
 */
function withFloor(built: Transaction, minOut: bigint): Transaction {
  const op = built.operations[0] as Operation.InvokeHostFunction;
  if (op.func.type !== 'hostFunctionTypeInvokeContract') throw new Error('not a contract call');
  const call = op.func.invokeContract;
  const args = call.args.map((a: xdr.ScVal, i: number) => (i === 4 ? nativeToScVal(minOut, { type: 'i128' }) : a));
  const invoke = new xdr.InvokeContractArgs({ contractAddress: call.contractAddress, functionName: call.functionName, args });
  const auth = (op.auth ?? []).map(
    (entry) =>
      new xdr.SorobanAuthorizationEntry({
        credentials: entry.credentials,
        rootInvocation: new xdr.SorobanAuthorizedInvocation({
          function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(invoke),
          subInvocations: entry.rootInvocation.subInvocations,
        }),
      }),
  );
  // Built afresh: TransactionBuilder.cloneFrom drops the Soroban resources in this SDK.
  const ext = (built.toEnvelope() as unknown as { v1: { tx: { ext: { sorobanData: xdr.SorobanTransactionData } } } }).v1.tx.ext;
  const resourceFee = BigInt(ext.sorobanData.resourceFee);
  return new TransactionBuilder(new Account(built.source, (BigInt(built.sequence) - 1n).toString()), {
    fee: (BigInt(built.fee) - resourceFee).toString(),
    networkPassphrase: net.passphrase,
    timebounds: built.timeBounds,
    sorobanData: ext.sorobanData,
  })
    .addOperation(Operation.invokeHostFunction({ func: xdr.HostFunction.hostFunctionTypeInvokeContract(invoke), auth }))
    .build();
}

const server = await startServer(0);
base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
let ok = true;
try {
  for (const k of [business, supplier]) {
    const res = await fetch(`https://friendbot.stellar.org/?addr=${k.publicKey()}`);
    if (!res.ok) throw new Error(`friendbot: ${res.status}`);
  }
  console.log(`business ${business.publicKey()}, supplier ${supplier.publicKey()}`);
  // The business holds the Treasury coin, minted by the test issuer; the supplier holds only reais.
  record.setup = {
    trustlines: await classic(business, [Operation.changeTrust({ asset: tusdy })]),
    supplierTrustline: await classic(supplier, [Operation.changeTrust({ asset: brl })]),
    funded: await classic(issuer, [Operation.payment({ destination: business.publicKey(), asset: tusdy, amount: '10' })]),
  };
  const treasury = await call('/v1/treasury?network=testnet');
  console.log(`tUSDY priced at $${treasury.feed.price} (RedStone, published ${treasury.feed.publishedAt}); feed ${treasury.feed.status}`);

  // Paid: exactly 10 BRL to the supplier, from tUSDY.
  const asked = { network: 'testnet', sell: coin.code, buy: 'BRL', buyAmount: '10', account: business.publicKey(), to: supplier.publicKey() };
  const built = await call('/v1/swaps', asked);
  const tx = TransactionBuilder.fromXDR(built.xdr, net.passphrase) as Transaction;
  tx.sign(business);
  const paid = await send(tx);
  if (paid.status !== 'SUCCESS') throw new Error(`the payment failed: ${paid.hash} ${paid.result ?? ''}`);
  const after = await balances(supplier);
  const left = await balances(business);
  ok &&= Number(after.BRL) >= 10;
  ok &&= !('USDC' in left) && !('BRL' in left);
  console.log(`paid: ${built.sell.amount} tUSDY -> ${built.via?.amount} USDC -> ${after.BRL} BRL to the supplier; ${paid.hash}`);
  record.paid = {
    tx: paid.hash,
    contract: built.contract,
    sold: built.sell,
    via: built.via,
    delivered: after.BRL,
    price: { tUSDY: treasury.feed.price, source: 'RedStone USDY/USD, Stellar mainnet', publishedAt: treasury.feed.publishedAt },
    route: built.route.map((leg: Record<string, any>) => ({ pool: leg.pool, sell: leg.sell, buy: leg.buy, rate: leg.rate })),
  };

  // Refused: the same payment, signed for 10.5 BRL from the same tUSDY.
  const again = await call('/v1/swaps', asked);
  const strict = withFloor(TransactionBuilder.fromXDR(again.xdr, net.passphrase) as Transaction, 105_000_000n);
  strict.sign(business);
  const before = await balances(business);
  const refused = await send(strict);
  const unchanged = await balances(business);
  ok &&= refused.status === 'FAILED' && before[coin.code] === unchanged[coin.code];
  console.log(`refused: asked 10.5 BRL for ${again.sell.amount} tUSDY: ${refused.status} ${refused.result ?? ''}; ${refused.hash}`);
  record.treasuryRefusal = {
    tx: refused.hash,
    asked: { asset: 'BRL', amount: '10.5' },
    offered: again.sell,
    quoted: again.buy,
    outcome: refused.result === 'Error(Contract, #104)' ? 'Error(Contract, #104): SlippageExceeded, the FX Router could not deliver the minimum' : (refused.result ?? refused.status),
    heldBefore: before[coin.code],
    heldAfter: unchanged[coin.code],
  };
} catch (error) {
  ok = false;
  console.error((error as Error).message);
} finally {
  // Test coins go back to their issuer, which retires them.
  for (const [k, assets] of [
    [business, [tusdy]],
    [supplier, [brl]],
  ] as const) {
    const left = await balances(k).catch(() => ({}) as Record<string, string>);
    const ops = assets.filter((a) => Number(left[a.code]) > 0).map((a) => Operation.payment({ destination: issuer.publicKey(), asset: a, amount: left[a.code] }));
    if (ops.length) await classic(k, ops).catch(() => undefined);
  }
  server.close();
}
if (!ok) {
  console.error('FAILED: nothing recorded');
  process.exit(1);
}
writeFileSync(new URL('../deployments/testnet-treasury.json', import.meta.url), `${JSON.stringify(record, null, 2)}\n`);
console.log('\nWrote deployments/testnet-treasury.json');
process.exit(0);
