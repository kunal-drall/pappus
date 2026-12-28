// Upload a new Pappus Account wasm to testnet and record its hash, without
// touching the FX guard or anything else in deployments/testnet.json.
//
//   stellar contract build --package pq-account   (in contracts/)
//   npm run deploy:account
//
// New accounts are created from this wasm. Existing accounts keep the code they
// were created with; v2 accounts live at a new address (the salt includes the
// version), so an owner key that made a v1 account can make a v2 one. v3 kept
// v2's salt: it changes no address, and an owner key with a v2 account keeps it.

import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Keypair, Operation, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { network } from '../src/config.ts';
import { LATEST_ACCOUNT_VERSION } from '../src/account.ts';
import { rpcServer, signAndSubmit } from '../src/soroban.ts';

const net = network('testnet');
const secret = process.env.PAPPUS_RELAYER_SECRET?.trim();
if (!secret) {
  console.error('No PAPPUS_RELAYER_SECRET: run "npm run deploy" first.');
  process.exit(1);
}
const deployer = Keypair.fromSecret(secret);
const wasm = readFileSync(new URL('../contracts/target/wasm32v1-none/release/pq_account.wasm', import.meta.url));
const hash = createHash('sha256').update(wasm).digest('hex');
const file = new URL('../deployments/testnet.json', import.meta.url);
const deployment = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> & { wasm?: Record<string, string> };

if (deployment.wasm?.pq_account === hash) {
  console.log(`pq_account ${hash} is already recorded in deployments/testnet.json`);
  process.exit(0);
}

const server = rpcServer(net);
const tx = new TransactionBuilder(await server.getAccount(deployer.publicKey()), { fee: '1000000', networkPassphrase: net.passphrase })
  .addOperation(Operation.uploadContractWasm({ wasm }))
  .setTimeout(120)
  .build();
const result = await signAndSubmit(net, (await server.prepareTransaction(tx)) as Transaction, deployer);
console.log(`upload pq_account v${LATEST_ACCOUNT_VERSION} (${wasm.length} bytes): ${result.hash}`);

const previous = { wasm: deployment.wasm?.pq_account ?? null, upload_tx: deployment.pq_account_upload_tx ?? null };
deployment.wasm = { ...deployment.wasm, pq_account: hash };
deployment.pq_account_upload_tx = result.hash;
deployment.pq_account_version = LATEST_ACCOUNT_VERSION;
deployment.pq_account_uploaded_at = new Date().toISOString();
const history = Array.isArray(deployment.pq_account_previous) ? deployment.pq_account_previous : [];
deployment.pq_account_previous = [previous, ...history];
writeFileSync(file, `${JSON.stringify(deployment, null, 2)}\n`);
console.log(`Recorded pq_account ${hash} in deployments/testnet.json`);
