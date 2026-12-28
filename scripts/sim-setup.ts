// Sets up the testnet simulator (idempotent; safe to re-run):
//   1. funds the issuer, market maker, sender and test anchor with friendbot
//   2. issues test ARS, PEN and NGNC from the Pappus test issuer (home domain pappus.dev); the test
//      anchor also trusts BRL and MXN, so the app can offer it as a recipient to try Pay with
//   3. gives the sender test USDC from the relayer
//   4. puts every corridor's order book into the healthy market condition
// The simulator keys are derived from PAPPUS_RELAYER_SECRET; nothing new needs storing.
//
//   npm run sim:setup

import { readFileSync, writeFileSync } from 'node:fs';
import { Account, Asset, Keypair, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { SIMULATED_CORRIDORS, SWAP_ONLY_COINS, network } from '../src/config.ts';
import { balanceOf, loadAccount } from '../src/horizon.ts';
import { fromStroops, toStroops } from '../src/amount.ts';
import { submitTransaction } from '../src/payments.ts';
import { setMarket, simKeys } from '../src/simulation.ts';

const SENDER_USDC = toStroops('250');
const ISSUE = { ARS: '1000000000', PEN: '5000000', NGNC: '1000000000' } as Record<string, string>;
const file = new URL('../deployments/testnet.json', import.meta.url);

const keys = simKeys();
const relayer = Keypair.fromSecret(process.env.PAPPUS_RELAYER_SECRET!.trim());
const record: Record<string, unknown> = { issuer: keys.issuer.publicKey(), maker: keys.maker.publicKey(), sender: keys.sender.publicKey(), anchor: keys.anchor.publicKey(), txs: {} };
const txs = record.txs as Record<string, string>;

// The issuer must be on record before network() lists the test assets.
const deployment = JSON.parse(readFileSync(file, 'utf8'));
deployment.simulation = { ...deployment.simulation, ...record, txs: { ...deployment.simulation?.txs } };
writeFileSync(file, `${JSON.stringify(deployment, null, 2)}\n`);

const net = network('testnet');
const usdc = net.stablecoins.USDC;
const locals = SIMULATED_CORRIDORS.map((c) => new Asset(c.code, keys.issuer.publicKey()));
const usdcAsset = new Asset(usdc.code, usdc.issuer);
const swapOnly = SWAP_ONLY_COINS.map((c) => new Asset(c.code, keys.issuer.publicKey()));

async function send(label: string, signer: Keypair, build: (b: TransactionBuilder) => void, extraSigners: Keypair[] = []) {
  const info = await loadAccount(net, signer.publicKey());
  if (!info) throw new Error(`${signer.publicKey()} missing`);
  const builder = new TransactionBuilder(new Account(signer.publicKey(), info.sequence), { fee: '10000', networkPassphrase: net.passphrase });
  build(builder);
  const tx = builder.setTimeout(60).build();
  tx.sign(signer, ...extraSigners);
  const result = await submitTransaction({ network: 'testnet', xdr: tx.toXDR() });
  txs[label] = result.hash;
  console.log(`${label.padEnd(26)} ${result.hash}`);
}

for (const [role, kp] of Object.entries(keys)) {
  if (await loadAccount(net, kp.publicKey())) continue;
  const res = await fetch(`https://friendbot.stellar.org/?addr=${kp.publicKey()}`);
  if (!res.ok) throw new Error(`friendbot failed for ${role}: ${res.status}`);
  console.log(`${`funded ${role}`.padEnd(26)} ${kp.publicKey()}`);
}

const has = async (kp: Keypair, asset: Asset) => {
  const info = await loadAccount(net, kp.publicKey());
  return info?.balances.some((b) => b.asset_code === asset.getCode() && b.asset_issuer === asset.getIssuer()) ?? false;
};

// Home domain lets explorers show the assets' names and "test asset" status from pappus.dev's stellar.toml.
const issuerInfo = await loadAccount(net, keys.issuer.publicKey());
if ((issuerInfo as { home_domain?: string } | null)?.home_domain !== 'pappus.dev') {
  await send('issuer home domain', keys.issuer, (b) => b.addOperation(Operation.setOptions({ homeDomain: 'pappus.dev' })));
}

for (const [role, assets] of [
  ['maker', [...locals, usdcAsset]],
  ['anchor', [...locals, ...swapOnly, usdcAsset]],
  ['sender', [usdcAsset]],
] as const) {
  const kp = keys[role];
  const missing: Asset[] = [];
  for (const asset of assets) if (!(await has(kp, asset))) missing.push(asset);
  if (missing.length) await send(`${role} trustlines`, kp, (b) => missing.forEach((asset) => b.addOperation(Operation.changeTrust({ asset }))));
}

const maker = await loadAccount(net, keys.maker.publicKey());
const toIssue = locals.filter((asset) => (balanceOf(maker!, { code: asset.getCode(), issuer: keys.issuer.publicKey(), fiat: '', market: null }) ?? 0n) < toStroops(ISSUE[asset.getCode()]) / 2n);
if (toIssue.length) {
  await send('issue test assets', keys.issuer, (b) =>
    toIssue.forEach((asset) => b.addOperation(Operation.payment({ destination: keys.maker.publicKey(), asset, amount: ISSUE[asset.getCode()] }))),
  );
}

const sender = await loadAccount(net, keys.sender.publicKey());
const senderUsdc = balanceOf(sender!, usdc) ?? 0n;
if (senderUsdc < SENDER_USDC) {
  await send('fund sender with USDC', relayer, (b) =>
    b.addOperation(Operation.payment({ destination: keys.sender.publicKey(), asset: usdcAsset, amount: fromStroops(SENDER_USDC - senderUsdc) })),
  );
}

for (const c of SIMULATED_CORRIDORS) {
  const result = await setMarket({ corridor: c.code, scenario: 'healthy' });
  txs[`healthy ${c.code}`] = result.hash;
  console.log(`${`healthy market ${c.code}`.padEnd(26)} ${result.hash}`);
}

const latest = JSON.parse(readFileSync(file, 'utf8'));
latest.simulation = { ...latest.simulation, ...record, txs: { ...latest.simulation?.txs, ...txs } };
writeFileSync(file, `${JSON.stringify(latest, null, 2)}\n`);
console.log('\nSimulator ready. Accounts and transactions are in deployments/testnet.json.');
