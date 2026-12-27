// Deploy the Pappus contracts to Stellar testnet.
//
//   npm run deploy                 both contracts
//   npm run deploy -- --guard-only the FX guard only; keeps the rest of deployments/testnet.json
//
// Needs contracts/target/wasm32v1-none/release/{fx_guard,pq_account}.wasm
// (build with `stellar contract build` in contracts/). Creates a deployer key
// on first run, funds it with friendbot and stores it in .env as
// PAPPUS_RELAYER_SECRET; the key never leaves this machine. Writes contract ids
// and transaction hashes to deployments/testnet.json.

import { readFileSync, writeFileSync, existsSync, appendFileSync, chmodSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Address, Keypair, Operation, TransactionBuilder, nativeToScVal, xdr, type Transaction } from '@stellar/stellar-sdk';
import { DEFAULT_POLICY, network } from '../src/config.ts';
import { feedsFor, pairLimits, type FeedSpec } from '../src/oracle.ts';
import type { OracleAsset } from '../src/guard.ts';
import { rpcServer, signAndSubmit } from '../src/soroban.ts';

const net = network('testnet');
const root = new URL('../', import.meta.url);
const wasmPath = (name: string) => new URL(`contracts/target/wasm32v1-none/release/${name}.wasm`, root);

function loadOrCreateDeployer(): Keypair {
  const existing = process.env.PAPPUS_RELAYER_SECRET?.trim();
  if (existing) return Keypair.fromSecret(existing);
  const kp = Keypair.random();
  const envFile = new URL('.env', root);
  appendFileSync(envFile, `${existsSync(envFile) ? '\n' : ''}# Testnet deployer and fee payer (created by scripts/deploy.ts)\nPAPPUS_RELAYER_SECRET=${kp.secret()}\n`);
  chmodSync(envFile, 0o600);
  console.log('Created a testnet deployer key and saved it to .env');
  return kp;
}

async function ensureFunded(kp: Keypair) {
  const server = rpcServer(net);
  try {
    await server.getAccount(kp.publicKey());
    return;
  } catch {
    const res = await fetch(`https://friendbot.stellar.org/?addr=${kp.publicKey()}`);
    if (!res.ok) throw new Error(`friendbot failed: ${res.status}`);
    console.log('Funded deployer with friendbot');
  }
}

async function run(kp: Keypair, op: xdr.Operation, label: string) {
  const server = rpcServer(net);
  const account = await server.getAccount(kp.publicKey());
  const tx = new TransactionBuilder(account, { fee: '1000000', networkPassphrase: net.passphrase })
    .addOperation(op)
    .setTimeout(120)
    .build();
  const prepared = (await server.prepareTransaction(tx)) as Transaction;
  const result = await signAndSubmit(net, prepared, kp);
  console.log(`${label}: ${result.hash}`);
  return result;
}

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const u32 = (n: number) => nativeToScVal(n, { type: 'u32' });
const entry = (key: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: sym(key), val });

/** The contract's `FeedAsset`: Base, Other(Symbol) or Stellar(Address). */
const feedAsset = (a: OracleAsset) =>
  a === null
    ? xdr.ScVal.scvVec([sym('Base')])
    : typeof a === 'string'
      ? xdr.ScVal.scvVec([sym('Other'), sym(a)])
      : xdr.ScVal.scvVec([sym('Stellar'), new Address(a.stellar).toScVal()]);

/** The contract's `Feed` (map keys in sorted order, as Soroban requires). */
const feedScVal = (f: FeedSpec) =>
  xdr.ScVal.scvMap([
    entry('from', feedAsset(f.from)),
    entry('kind', xdr.ScVal.scvVec([sym(f.kind === 'official' ? 'Official' : 'Market')])),
    entry('oracle', new Address(f.oracle).toScVal()),
    entry('records', u32(f.records ?? 1)),
    entry('to', feedAsset(f.to)),
  ]);

/** The contract's `PairConfig` for a pair, built from the same config the API uses. */
function pairConfig(from: string, to: string): xdr.ScVal {
  const coin = (code: string) => {
    const c = net.stablecoins[code];
    if (!c) throw new Error(`unknown coin ${code}`);
    return c;
  };
  const feeds = feedsFor(net, coin(from), coin(to)).filter((f) => !f.network); // the contract reads this network only
  const limits = pairLimits(DEFAULT_POLICY, coin(from), coin(to));
  return xdr.ScVal.scvMap([
    entry('feeds', xdr.ScVal.scvVec(feeds.map(feedScVal))),
    entry('max_basis_bps', u32(limits.maxBasisBps)),
    entry('max_jump_bps', u32(limits.maxJumpBps)),
  ]);
}

const policyScVal = xdr.ScVal.scvMap([
  new xdr.ScMapEntry({ key: sym('max_age'), val: nativeToScVal(DEFAULT_POLICY.maxAgeSec, { type: 'u64' }) }),
  new xdr.ScMapEntry({ key: sym('max_spread_bps'), val: nativeToScVal(DEFAULT_POLICY.maxSpreadBps, { type: 'u32' }) }),
  new xdr.ScMapEntry({ key: sym('max_tolerance_bps'), val: nativeToScVal(DEFAULT_POLICY.maxToleranceBps, { type: 'u32' }) }),
  new xdr.ScMapEntry({ key: sym('min_feeds'), val: nativeToScVal(DEFAULT_POLICY.minFeeds, { type: 'u32' }) }),
]);

async function main() {
  const guardOnly = process.argv.includes('--guard-only');
  const deployer = loadOrCreateDeployer();
  await ensureFunded(deployer);
  console.log(`Deployer ${deployer.publicKey()}`);
  const outFile = new URL('deployments/testnet.json', root);
  const previous = guardOnly && existsSync(outFile) ? (JSON.parse(readFileSync(outFile, 'utf8')) as Record<string, unknown>) : {};
  const deployment: Record<string, unknown> = {
    ...previous,
    network: 'testnet',
    deployedAt: new Date().toISOString(),
    deployer: deployer.publicKey(),
  };

  const wasms: Record<string, string> = { ...((previous.wasm as Record<string, string>) ?? {}) };
  for (const name of guardOnly ? ['fx_guard'] : ['fx_guard', 'pq_account']) {
    const wasm = readFileSync(wasmPath(name));
    const hash = createHash('sha256').update(wasm).digest('hex');
    const res = await run(deployer, Operation.uploadContractWasm({ wasm }), `upload ${name}`);
    wasms[name] = hash;
    deployment[`${name}_upload_tx`] = res.hash;
  }
  deployment.wasm = wasms;

  const created = await run(
    deployer,
    Operation.createCustomContract({
      address: new Address(deployer.publicKey()),
      wasmHash: Buffer.from(wasms.fx_guard, 'hex'),
      salt: createHash('sha256').update(`pappus-fx-guard-${Date.now()}`).digest(),
      constructorArgs: [new Address(deployer.publicKey()).toScVal(), policyScVal],
    }),
    'create fx-guard',
  );
  const guard = String(created.returnValue); // the RPC decodes the new contract's address to a C... string
  deployment.guard = { contract: guard, create_tx: created.hash, policy: DEFAULT_POLICY };
  console.log(`fx-guard ${guard}`);

  const pairs: Array<[string, string]> = [
    ['USDC', 'EURC'],
    ['EURC', 'USDC'],
  ];
  const pairTxs: Record<string, string> = {};
  for (const [from, to] of pairs) {
    const res = await run(
      deployer,
      Operation.invokeContractFunction({
        contract: guard,
        function: 'set_pair',
        args: [sym(from), sym(to), pairConfig(from, to)],
      }),
      `set_pair ${from}->${to}`,
    );
    pairTxs[`${from}->${to}`] = res.hash;
  }
  (deployment.guard as Record<string, unknown>).set_pair_txs = pairTxs;

  writeFileSync(outFile, `${JSON.stringify(deployment, null, 2)}\n`);
  console.log('\nWrote deployments/testnet.json');
  console.log(`Add PAPPUS_TESTNET_GUARD=${guard} to .env to make the API read the reference from the contract.`);
}

await main();
