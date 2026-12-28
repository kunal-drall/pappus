// Deploy an FX Reserve on testnet: a coin backed by dollars, minted only by the reserve.
//
//   stellar contract build --package fx-reserve        (in contracts/)
//   npm run deploy:reserve                              pMXN: issuer, coin, reserve, lock, buffer, one mint and redemption
//   npm run deploy:reserve -- --buffer 50               add 50 USDC of buffer to the recorded reserve
//   npm run deploy:reserve -- --config                  re-apply RESERVE_CONFIG to the recorded reserve
//
// Each step checks the ledger first, so a run that stops part-way can be repeated:
//
// 1. A new issuer account, derived from the relayer's secret, issues the coin (code pMXN).
// 2. The coin's Stellar Asset Contract is deployed, then the FX Reserve with the
//    relayer as its operator.
// 3. The issuer makes the reserve the coin's admin, then sets its own key's weight
//    to zero. From then on no key can mint the coin; only the reserve can, and only
//    for dollars paid in.
// 4. The relayer funds the operator's buffer and, as evidence, mints and redeems once.
//
// Records the reserve in deployments/testnet.json under "reserves".

import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Address, Asset, Keypair, Operation, TransactionBuilder, nativeToScVal, xdr, type Transaction } from '@stellar/stellar-sdk';
import { network } from '../src/config.ts';
import { tokenContract } from '../src/account.ts';
import { fromStroops, toStroops } from '../src/amount.ts';
import { rpcServer, signAndSubmit, simulateRead } from '../src/soroban.ts';

/**
 * The operator's terms on testnet: the pools' spreads and breakers, limits in USDC,
 * and a floor of $1.20 held for every dollar of coin outstanding.
 */
const RESERVE_CONFIG = {
  spreadBps: 30,
  weekendSpreadBps: 100,
  maxAgeSec: 600,
  maxJumpBps: 300,
  limitWindow: '100',
  limitDay: '500',
  minRatioBps: 12_000,
};
const CODE = 'pMXN';
const SYMBOL = 'MXN';
const FIRST_BUFFER = '100';

const net = network('testnet');
const secret = process.env.PAPPUS_RELAYER_SECRET?.trim();
if (!secret) {
  console.error('No PAPPUS_RELAYER_SECRET: run "npm run deploy" first.');
  process.exit(1);
}
const operator = Keypair.fromSecret(secret);
const issuer = Keypair.fromRawEd25519Seed(createHash('sha256').update(`pappus-reserve-v1:issuer:${CODE}:${secret}`).digest());
const args = process.argv.slice(2);
const flag = (name: string) => args.indexOf(name);
const file = new URL('../deployments/testnet.json', import.meta.url);
const deployment = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> & {
  wasm?: Record<string, string>;
  reserves?: Record<string, Record<string, unknown> & { contract?: string }>;
};
const asset = new Asset(CODE, issuer.publicKey());
const coinToken = asset.contractId(net.passphrase);
const usdToken = tokenContract(net, 'USDC');
const server = rpcServer(net);

async function run(ops: xdr.Operation | xdr.Operation[], label: string, signer = operator, soroban = true) {
  const builder = new TransactionBuilder(await server.getAccount(signer.publicKey()), { fee: '1000000', networkPassphrase: net.passphrase });
  for (const op of Array.isArray(ops) ? ops : [ops]) builder.addOperation(op);
  const tx = builder.setTimeout(120).build();
  const result = await signAndSubmit(net, soroban ? ((await server.prepareTransaction(tx)) as Transaction) : tx, signer);
  console.log(`${label}: ${result.hash}`);
  return result;
}

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const struct = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((key) => new xdr.ScMapEntry({ key: sym(key), val: fields[key] })),
  );
const config = struct({
  active: xdr.ScVal.scvBool(true),
  limit_day: nativeToScVal(toStroops(RESERVE_CONFIG.limitDay), { type: 'i128' }),
  limit_window: nativeToScVal(toStroops(RESERVE_CONFIG.limitWindow), { type: 'i128' }),
  max_age: nativeToScVal(RESERVE_CONFIG.maxAgeSec, { type: 'u64' }),
  max_jump_bps: nativeToScVal(RESERVE_CONFIG.maxJumpBps, { type: 'u32' }),
  min_ratio_bps: nativeToScVal(RESERVE_CONFIG.minRatioBps, { type: 'u32' }),
  spread_bps: nativeToScVal(RESERVE_CONFIG.spreadBps, { type: 'u32' }),
  weekend_spread_bps: nativeToScVal(RESERVE_CONFIG.weekendSpreadBps, { type: 'u32' }),
});
const i128 = (v: bigint) => nativeToScVal(v, { type: 'i128' });
const exists = (contract: string, fn: string, fnArgs: xdr.ScVal[] = []) =>
  simulateRead(net, contract, fn, fnArgs).then(
    (v) => v,
    () => undefined,
  );

/** The issuer's account entry: whether it exists, and its master key's weight. */
async function issuerState(): Promise<{ exists: boolean; masterWeight: number }> {
  const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: issuer.xdrPublicKey() }));
  const { entries } = await server.getLedgerEntries(key);
  const data = entries[0]?.val as unknown as { type: string; account: { thresholds: { value: Uint8Array } | Uint8Array } } | undefined;
  if (!data || data.type !== 'account') return { exists: false, masterWeight: 0 };
  const t = data.account.thresholds;
  return { exists: true, masterWeight: (t instanceof Uint8Array ? t : t.value)[0] };
}

const record = (deployment.reserves?.[CODE] ?? {}) as Record<string, unknown> & { contract?: string };
const save = () => {
  deployment.reserves = { ...deployment.reserves, [CODE]: record };
  writeFileSync(file, `${JSON.stringify(deployment, null, 2)}\n`);
};

async function swap(contract: string, sell: string, amount: bigint, label: string) {
  return run(
    Operation.invokeContractFunction({
      contract,
      function: 'swap',
      args: [new Address(operator.publicKey()).toScVal(), new Address(sell).toScVal(), i128(amount), i128(1n)],
    }),
    label,
  );
}

async function fund(contract: string, amount: string) {
  const res = await run(
    Operation.invokeContractFunction({
      contract: usdToken,
      function: 'transfer',
      args: [new Address(operator.publicKey()).toScVal(), new Address(contract).toScVal(), i128(toStroops(amount))],
    }),
    `buffer ${amount} USDC`,
  );
  const funded = Array.isArray(record.buffer_txs) ? (record.buffer_txs as unknown[]) : [];
  record.buffer_txs = [...funded, { usd: amount, tx: res.hash }];
}

if (flag('--config') >= 0) {
  if (!record.contract) throw new Error(`no ${CODE} reserve in deployments/testnet.json`);
  await run(Operation.invokeContractFunction({ contract: record.contract, function: 'set_config', args: [config] }), `set_config ${CODE}`);
  record.config = RESERVE_CONFIG;
  save();
  process.exit(0);
}
if (flag('--buffer') >= 0) {
  if (!record.contract) throw new Error(`no ${CODE} reserve in deployments/testnet.json`);
  await fund(record.contract, args[flag('--buffer') + 1] ?? '0');
  save();
  process.exit(0);
}

// 1. The issuer.
let state = await issuerState();
if (!state.exists) {
  const res = await run(Operation.createAccount({ destination: issuer.publicKey(), startingBalance: '3' }), `create issuer ${issuer.publicKey()}`, operator, false);
  record.issuer_tx = res.hash;
  state = await issuerState();
}
record.coin = { code: CODE, issuer: issuer.publicKey(), contract: coinToken };
record.symbol = SYMBOL;

// 2. The coin's asset contract, then the reserve.
if ((await exists(coinToken, 'decimals')) === undefined) {
  const res = await run(Operation.createStellarAssetContract({ asset }), `deploy ${CODE} asset contract ${coinToken}`);
  record.asset_contract_tx = res.hash;
}
if (!record.contract) {
  const wasm = readFileSync(new URL('../contracts/target/wasm32v1-none/release/fx_reserve.wasm', import.meta.url));
  const hash = createHash('sha256').update(wasm).digest('hex');
  const upload = await run(Operation.uploadContractWasm({ wasm }), `upload fx_reserve (${wasm.length} bytes)`);
  const created = await run(
    Operation.createCustomContract({
      address: new Address(operator.publicKey()),
      wasmHash: Buffer.from(hash, 'hex'),
      salt: createHash('sha256').update(`pappus-fx-reserve-${CODE}-${issuer.publicKey()}`).digest(),
      constructorArgs: [
        new Address(operator.publicKey()).toScVal(),
        new Address(usdToken).toScVal(),
        new Address(coinToken).toScVal(),
        sym(SYMBOL),
        new Address(net.oracles.fx).toScVal(),
        config,
      ],
    }),
    `create fx-reserve ${CODE}`,
  );
  deployment.wasm = { ...deployment.wasm, fx_reserve: hash };
  Object.assign(record, {
    contract: String(created.returnValue),
    operator: operator.publicKey(),
    usd: usdToken,
    oracle: net.oracles.fx,
    config: RESERVE_CONFIG,
    upload_tx: upload.hash,
    create_tx: created.hash,
    deployedAt: new Date().toISOString(),
  });
  save();
  console.log(`fx-reserve ${CODE} ${record.contract}`);
}
const reserve = record.contract!;

// 3. Hand the coin to the reserve, then lock the issuer.
const admin = await exists(coinToken, 'admin');
if (admin !== reserve) {
  if (state.masterWeight === 0) throw new Error(`the issuer is locked but ${reserve} isn't the coin's admin`);
  const res = await run(
    Operation.invokeContractFunction({ contract: coinToken, function: 'set_admin', args: [new Address(reserve).toScVal()] }),
    `make the reserve ${CODE}'s admin`,
    issuer,
  );
  record.set_admin_tx = res.hash;
  save();
}
if (state.masterWeight !== 0) {
  const res = await run(Operation.setOptions({ masterWeight: 0 }), `lock the issuer (master weight 0)`, issuer, false);
  record.lock_tx = res.hash;
  save();
}

// 4. The buffer, then one mint and one redemption as evidence.
if (!record.buffer_txs) await fund(reserve, FIRST_BUFFER);
if (!record.mint_tx) {
  const line = await run(Operation.changeTrust({ asset }), `the operator trusts ${CODE}`, operator, false);
  record.trust_tx = line.hash;
  const minted = await swap(reserve, usdToken, toStroops('10'), `mint: 10 USDC for ${CODE}`);
  record.mint_tx = minted.hash;
  record.minted = fromStroops(BigInt(String(minted.returnValue)));
  save();
}
if (!record.redeem_tx) {
  const back = toStroops('50');
  const redeemed = await swap(reserve, coinToken, back, `redeem: 50 ${CODE} for USDC`);
  record.redeem_tx = redeemed.hash;
  record.redeemed = { [CODE]: '50', USDC: fromStroops(BigInt(String(redeemed.returnValue))) };
  save();
}
const backing = (await simulateRead(net, reserve, 'backing', [])) as Record<string, unknown>;
console.log('backing', JSON.stringify(backing, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
save();
console.log('Recorded the reserve in deployments/testnet.json');
