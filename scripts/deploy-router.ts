// Deploy the FX Router (a swap through one or two FX Pools, delivered to any account) on
// testnet, and check it quotes every route between the recorded pools.
//
//   stellar contract build --package fx-router          (in contracts/)
//   npm run deploy:router                               deploy, unless one is recorded
//   npm run deploy:router -- --new                      deploy a new version; the old one is kept under router_previous
//
// The router has no owner, settings or constructor: the relayer key (PAPPUS_RELAYER_SECRET)
// only pays to upload and create it. Records it in deployments/testnet.json under "router".

import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Address, Keypair, Operation, TransactionBuilder, nativeToScVal, xdr, type Transaction } from '@stellar/stellar-sdk';
import { network } from '../src/config.ts';
import { fromStroops } from '../src/amount.ts';
import { rpcServer, signAndSubmit, simulateRead } from '../src/soroban.ts';

const net = network('testnet');
const secret = process.env.PAPPUS_RELAYER_SECRET?.trim();
if (!secret) {
  console.error('No PAPPUS_RELAYER_SECRET: run "npm run deploy" first.');
  process.exit(1);
}
const payer = Keypair.fromSecret(secret);
const file = new URL('../deployments/testnet.json', import.meta.url);
const deployment = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> & {
  wasm?: Record<string, string>;
  pools?: Record<string, { contract: string }>;
  router?: Record<string, unknown> & { contract?: string };
  router_previous?: Array<Record<string, unknown>>;
};

async function run(op: xdr.Operation, label: string) {
  const server = rpcServer(net);
  const tx = new TransactionBuilder(await server.getAccount(payer.publicKey()), { fee: '1000000', networkPassphrase: net.passphrase })
    .addOperation(op)
    .setTimeout(120)
    .build();
  const result = await signAndSubmit(net, (await server.prepareTransaction(tx)) as Transaction, payer);
  console.log(`${label}: ${result.hash}`);
  return result;
}

async function deploy(): Promise<string> {
  const wasm = readFileSync(new URL('../contracts/target/wasm32v1-none/release/fx_router.wasm', import.meta.url));
  const hash = createHash('sha256').update(wasm).digest('hex');
  const upload = await run(Operation.uploadContractWasm({ wasm }), `upload fx_router (${wasm.length} bytes)`);
  const created = await run(
    Operation.createCustomContract({
      address: new Address(payer.publicKey()),
      wasmHash: Buffer.from(hash, 'hex'),
      salt: createHash('sha256').update(`pappus-fx-router-${Date.now()}`).digest(),
    }),
    'create fx-router',
  );
  const contract = String(created.returnValue);
  deployment.wasm = { ...deployment.wasm, fx_router: hash };
  deployment.router = { contract, upload_tx: upload.hash, create_tx: created.hash, deployedAt: new Date().toISOString() };
  console.log(`fx-router ${contract}`);
  return contract;
}

/** Quotes one unit of each pool's currency into every other's. */
async function check(router: string) {
  const pools = Object.entries(deployment.pools ?? {}) as Array<[string, { contract: string; local?: string }]>;
  for (const [from, a] of pools) {
    for (const [to, b] of pools) {
      if (from === to) continue;
      const q = (await simulateRead(net, router, 'quote', [
        new Address(a.local!).toScVal(),
        xdr.ScVal.scvVec([new Address(a.contract).toScVal(), new Address(b.contract).toScVal()]),
        nativeToScVal(10_000_000n, { type: 'i128' }),
      ])) as { legs: Array<{ amount_out: bigint }>; amount_out: bigint };
      console.log(`1 ${from} -> ${fromStroops(q.legs[0].amount_out)} USDC -> ${fromStroops(q.amount_out)} ${to}`);
    }
  }
}

if (process.argv.includes('--new') && deployment.router?.contract) {
  deployment.router_previous = [...(deployment.router_previous ?? []), { ...deployment.router, retiredAt: new Date().toISOString() }];
  delete deployment.router;
}
const router = deployment.router?.contract ?? (await deploy());
writeFileSync(file, `${JSON.stringify(deployment, null, 2)}\n`);
await check(router);
console.log('Recorded the router in deployments/testnet.json');
