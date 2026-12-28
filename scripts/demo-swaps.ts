// Swaps on testnet, end to end through the HTTP API, with fresh accounts:
//
// 1. Best execution: 10 USDC for test pesos. The quote asks the FX Pool and the Stellar
//    order book; when the book pays more it fills there, as a path payment whose destMin
//    is the pool's price, so the network refuses anything worse.
// 2. Paying in someone else's currency: 2 USDC from the payer become test reais in a
//    supplier's account, through the FX Router and one pool.
// 3. The same from pesos: the router sells them to the peso pool, the dollars to the
//    real pool, and the supplier receives reais. The payer never holds reais or dollars.
//
// The payer buys its test USDC with Friendbot XLM on the testnet order book, and the test
// coins go back to their issuer at the end. Writes deployments/testnet-swaps.json.
//
//   npm run demo:swaps

import { writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { Asset, Horizon, Keypair, Operation, TransactionBuilder, type xdr } from '@stellar/stellar-sdk';
import { network } from '../src/config.ts';
import { simKeys } from '../src/simulation.ts';
import { startServer } from '../src/server.ts';

const net = network('testnet');
const horizon = new Horizon.Server(net.horizonUrl);
const { issuer } = simKeys();
const payer = Keypair.random();
const supplier = Keypair.random();
const usdc = new Asset('USDC', net.stablecoins.USDC.issuer);
const ars = new Asset('ARS', issuer.publicKey());
const brl = new Asset('BRL', issuer.publicKey());
const record: Record<string, unknown> = { network: 'testnet', ranAt: new Date().toISOString(), payer: payer.publicKey(), supplier: supplier.publicKey() };

let base = '';
async function post(path: string, body: unknown) {
  const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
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

/** Builds the swap, signs it as the payer, submits it, and waits for the ledger. */
async function swap(body: Record<string, string>) {
  const built = await post('/v1/swaps', { network: 'testnet', account: payer.publicKey(), ...body });
  const tx = TransactionBuilder.fromXDR(built.xdr, net.passphrase);
  tx.sign(payer);
  const sent = await post('/v1/transactions', { network: 'testnet', xdr: tx.toXDR() });
  await new Promise((r) => setTimeout(r, 6000));
  console.log(
    `${body.amount} ${body.sell} -> ${body.buy}${body.to ? ' for the supplier' : ''} on ${built.venue}: quoted ${built.buy.amount}, at least ${built.minReceived.amount} ` +
      `(pool ${built.compared.fxPool.amount}, order book ${built.compared.stellarDex?.amount ?? 'none'}); ${sent.hash}`,
  );
  return { built, hash: sent.hash as string };
}

const server = await startServer(0);
base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
let ok = true;
try {
  for (const k of [payer, supplier]) {
    const res = await fetch(`https://friendbot.stellar.org/?addr=${k.publicKey()}`);
    if (!res.ok) throw new Error(`friendbot: ${res.status}`);
  }
  console.log(`payer ${payer.publicKey()}, supplier ${supplier.publicKey()}`);
  // The payer holds dollars and pesos; the supplier only reais.
  await classic(payer, [
    Operation.changeTrust({ asset: usdc }),
    Operation.changeTrust({ asset: ars }),
    Operation.pathPaymentStrictSend({ sendAsset: Asset.native(), sendAmount: '25', destination: payer.publicKey(), destAsset: usdc, destMin: '15', path: [] }),
  ]);
  await classic(supplier, [Operation.changeTrust({ asset: brl })]);

  const best = await swap({ sell: 'USDC', buy: 'ARS', amount: '10' });
  const held = await balances(payer);
  ok &&= Number(held.ARS) >= Number(best.built.minReceived.amount) && Number(best.built.minReceived.amount) >= Number(best.built.compared.fxPool.amount);
  record.bestExecution = {
    tx: best.hash,
    venue: best.built.venue,
    sold: best.built.sell,
    received: held.ARS,
    pool: best.built.compared.fxPool.amount,
    orderBook: best.built.compared.stellarDex?.amount ?? null,
    destMin: best.built.minReceived.amount,
  };

  const fromDollars = await swap({ sell: 'USDC', buy: 'BRL', amount: '2', to: supplier.publicKey() });
  const after1 = await balances(supplier);
  const fromPesos = await swap({ sell: 'ARS', buy: 'BRL', amount: '5000', to: supplier.publicKey() });
  const after2 = await balances(supplier);
  ok &&= Number(after1.BRL) >= Number(fromDollars.built.minReceived.amount);
  ok &&= Number(after2.BRL) - Number(after1.BRL) >= Number(fromPesos.built.minReceived.amount);
  ok &&= !('BRL' in (await balances(payer)));
  record.payInTheirCurrency = [
    { tx: fromDollars.hash, contract: fromDollars.built.contract, sold: fromDollars.built.sell, delivered: after1.BRL },
    { tx: fromPesos.hash, contract: fromPesos.built.contract, sold: fromPesos.built.sell, via: fromPesos.built.via, delivered: (Number(after2.BRL) - Number(after1.BRL)).toFixed(7) },
  ];
} catch (error) {
  ok = false;
  console.error((error as Error).message);
} finally {
  // Test coins go back to their issuer, which retires them.
  for (const [k, assets] of [
    [payer, [ars]],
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
writeFileSync(new URL('../deployments/testnet-swaps.json', import.meta.url), `${JSON.stringify(record, null, 2)}\n`);
console.log('\nWrote deployments/testnet-swaps.json');
process.exit(0);
