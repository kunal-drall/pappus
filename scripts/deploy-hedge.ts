// Deploy the FX Hedge contract (rate locks) to testnet, set its markets and fund its pool.
//
//   stellar contract build --package fx-hedge     (in contracts/)
//   npm run deploy:hedge                          deploy, set markets, fund 250 USDC
//   npm run deploy:hedge -- --markets             update the markets of the recorded contract
//   npm run deploy:hedge -- --fund 100            add 100 USDC to the recorded contract's pool
//   npm run deploy:hedge -- --retire              withdraw the recorded contract's free USDC
//                                                 to the operator (before a redeploy)
//
// The relayer key (PAPPUS_RELAYER_SECRET) becomes the pool's operator. It funds the
// pool from its own test USDC and can withdraw only free liquidity. Records the
// contract in deployments/testnet.json under "hedge".

import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Address, Keypair, Operation, TransactionBuilder, nativeToScVal, xdr, type Transaction } from '@stellar/stellar-sdk';
import { network } from '../src/config.ts';
import { tokenContract } from '../src/account.ts';
import { fromStroops, toStroops } from '../src/amount.ts';
import { HEDGE_MARKETS, HEDGE_POLICY } from '../src/hedge.ts';
import { rpcServer, signAndSubmit, simulateRead } from '../src/soroban.ts';

const net = network('testnet');
const secret = process.env.PAPPUS_RELAYER_SECRET?.trim();
if (!secret) {
  console.error('No PAPPUS_RELAYER_SECRET: run "npm run deploy" first.');
  process.exit(1);
}
const operator = Keypair.fromSecret(secret);
const file = new URL('../deployments/testnet.json', import.meta.url);
const deployment = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> & {
  wasm?: Record<string, string>;
  hedge?: Record<string, unknown> & { contract?: string };
  hedge_previous?: Array<Record<string, unknown>>;
};

async function run(op: xdr.Operation, label: string) {
  const server = rpcServer(net);
  const tx = new TransactionBuilder(await server.getAccount(operator.publicKey()), { fee: '1000000', networkPassphrase: net.passphrase })
    .addOperation(op)
    .setTimeout(120)
    .build();
  const result = await signAndSubmit(net, (await server.prepareTransaction(tx)) as Transaction, operator);
  console.log(`${label}: ${result.hash}`);
  return result;
}

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
/** A contract struct: map entries in sorted key order, as Soroban requires. */
const struct = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((key) => new xdr.ScMapEntry({ key: sym(key), val: fields[key] })),
  );

const policy = struct({
  max_age: nativeToScVal(HEDGE_POLICY.maxAgeSec, { type: 'u64' }),
  max_cap_bps: nativeToScVal(HEDGE_POLICY.maxCapBps, { type: 'u32' }),
  max_tenor: nativeToScVal(HEDGE_POLICY.maxTenorSec, { type: 'u64' }),
  min_cap_bps: nativeToScVal(HEDGE_POLICY.minCapBps, { type: 'u32' }),
  min_tenor: nativeToScVal(HEDGE_POLICY.minTenorSec, { type: 'u64' }),
});

async function deploy(): Promise<string> {
  const wasm = readFileSync(new URL('../contracts/target/wasm32v1-none/release/fx_hedge.wasm', import.meta.url));
  const hash = createHash('sha256').update(wasm).digest('hex');
  const upload = await run(Operation.uploadContractWasm({ wasm }), `upload fx_hedge (${wasm.length} bytes)`);
  const created = await run(
    Operation.createCustomContract({
      address: new Address(operator.publicKey()),
      wasmHash: Buffer.from(hash, 'hex'),
      salt: createHash('sha256').update(`pappus-fx-hedge-${Date.now()}`).digest(),
      constructorArgs: [
        new Address(operator.publicKey()).toScVal(),
        new Address(tokenContract(net, 'USDC')).toScVal(),
        new Address(net.oracles.fx).toScVal(),
        policy,
      ],
    }),
    'create fx-hedge',
  );
  const contract = String(created.returnValue);
  if (deployment.hedge?.contract) {
    // Keep the old contract on record: its hedges stay readable and settleable on-chain.
    deployment.hedge_previous = [
      ...(deployment.hedge_previous ?? []),
      {
        contract: deployment.hedge.contract,
        wasm: deployment.wasm?.fx_hedge,
        deployedAt: deployment.hedge.deployedAt,
        retiredAt: new Date().toISOString(),
        retire_tx: deployment.hedge.retire_tx ?? null,
      },
    ];
  }
  deployment.wasm = { ...deployment.wasm, fx_hedge: hash };
  deployment.hedge = {
    contract,
    operator: operator.publicKey(),
    token: tokenContract(net, 'USDC'),
    oracle: net.oracles.fx,
    upload_tx: upload.hash,
    create_tx: created.hash,
    deployedAt: new Date().toISOString(),
    policy: HEDGE_POLICY,
  };
  console.log(`fx-hedge ${contract}`);
  return contract;
}

async function setMarkets(contract: string) {
  const txs: Record<string, string> = {};
  for (const m of HEDGE_MARKETS) {
    const market = struct({
      active: xdr.ScVal.scvBool(true),
      carry_bps: nativeToScVal(m.carryBps, { type: 'i32' }),
      max_notional: nativeToScVal(toStroops(m.maxAmount), { type: 'i128' }),
      min_notional: nativeToScVal(toStroops(m.minAmount), { type: 'i128' }),
      spread_bps: nativeToScVal(m.spreadBps, { type: 'u32' }),
    });
    const res = await run(Operation.invokeContractFunction({ contract, function: 'set_market', args: [sym(m.currency), market] }), `set_market ${m.currency}`);
    txs[m.currency] = res.hash;
  }
  deployment.hedge = { ...deployment.hedge, markets: HEDGE_MARKETS, set_market_txs: txs };
}

async function fund(contract: string, amount: string) {
  const res = await run(
    Operation.invokeContractFunction({ contract, function: 'fund', args: [nativeToScVal(toStroops(amount), { type: 'i128' })] }),
    `fund ${amount} USDC`,
  );
  const funded = Array.isArray(deployment.hedge?.fund_txs) ? (deployment.hedge.fund_txs as unknown[]) : [];
  deployment.hedge = { ...deployment.hedge, fund_txs: [...funded, { amount, tx: res.hash }] };
}

/** Move the contract's free liquidity back to the operator. Reserved margin and collateral stay. */
async function retire(contract: string) {
  const pool = (await simulateRead(net, contract, 'pool', [])) as { free: bigint };
  if (pool.free <= 0n) return console.log('nothing free to withdraw');
  const res = await run(
    Operation.invokeContractFunction({
      contract,
      function: 'withdraw',
      args: [nativeToScVal(pool.free, { type: 'i128' }), new Address(operator.publicKey()).toScVal()],
    }),
    `withdraw ${fromStroops(pool.free)} USDC`,
  );
  deployment.hedge = { ...deployment.hedge, retire_tx: res.hash };
}

const args = process.argv.slice(2);
const fundAt = args.indexOf('--fund');
const existing = deployment.hedge?.contract;
if (args.includes('--retire')) {
  if (!existing) throw new Error('no hedge contract in deployments/testnet.json');
  await retire(existing);
} else if (args.includes('--markets') || fundAt >= 0) {
  if (!existing) throw new Error('no hedge contract in deployments/testnet.json; run npm run deploy:hedge first');
  if (args.includes('--markets')) await setMarkets(existing);
  if (fundAt >= 0) await fund(existing, args[fundAt + 1] ?? '');
} else {
  const contract = await deploy();
  await setMarkets(contract);
  await fund(contract, '250');
}
writeFileSync(file, `${JSON.stringify(deployment, null, 2)}\n`);
console.log('Recorded the hedge contract in deployments/testnet.json');
