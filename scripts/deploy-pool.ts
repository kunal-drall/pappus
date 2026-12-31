// Deploy an FX Pool (swaps at the oracle's rate) for a simulated currency on testnet,
// and stock it.
//
//   stellar contract build --package fx-pool           (in contracts/)
//   npm run deploy:pool                                 ARS: deploy, stock 60 USDC and 100,000 ARS
//   npm run deploy:pool -- --currency BRL               another test coin the oracle prices (BRL, MXN)
//   npm run deploy:pool -- --currency tUSDY             the Treasury coin, priced by its FX Feed (npm run deploy:treasury)
//   npm run deploy:pool -- --config                     re-apply POOL_CONFIG to the recorded pool
//   npm run deploy:pool -- --stock 20 50000             add 20 USDC and 50,000 of the currency
//
// The relayer key (PAPPUS_RELAYER_SECRET) becomes the pool's operator and stocks its
// dollars; the simulator's test issuer (derived from the same secret) mints the local
// coin straight to the pool. Records the pool in deployments/testnet.json under "pools".

import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Address, Asset, Keypair, Operation, TransactionBuilder, nativeToScVal, xdr, type Transaction } from '@stellar/stellar-sdk';
import { network } from '../src/config.ts';
import { tokenContract } from '../src/account.ts';
import { toStroops, toUnits } from '../src/amount.ts';
import { simKeys } from '../src/simulation.ts';
import { rpcServer, signAndSubmit, simulateRead } from '../src/soroban.ts';

/**
 * The operator's terms on testnet. The spread is what a swap costs either way; the
 * weekend spread covers the hours FX markets are shut. max_age allows one oracle
 * period plus its publishing delay; a jump of more than 3% between consecutive
 * records halts swaps until the next record agrees. Limits are in USDC.
 */
const FX_CONFIG = {
  spreadBps: 30,
  weekendSpreadBps: 100,
  maxAgeSec: 600,
  maxJumpBps: 300,
  limitWindow: '50',
  limitDay: '250',
};
/**
 * A Treasury coin trades every day against a price that moves about 0.01% a day: a
 * narrow spread, no weekend widening, and a breaker at 1% between feed records.
 */
const TREASURY_CONFIG = { ...FX_CONFIG, spreadBps: 10, weekendSpreadBps: 10, maxJumpBps: 100 };

const net = network('testnet');
const secret = process.env.PAPPUS_RELAYER_SECRET?.trim();
if (!secret) {
  console.error('No PAPPUS_RELAYER_SECRET: run "npm run deploy" first.');
  process.exit(1);
}
const operator = Keypair.fromSecret(secret);
const { issuer } = simKeys(secret);
const args = process.argv.slice(2);
const flag = (name: string) => args.indexOf(name);
const given = (flag('--currency') >= 0 ? args[flag('--currency') + 1] : 'ARS').toUpperCase();
// Codes are matched without regard to case, then spelled as the network spells them (tUSDY).
const currency = [...Object.keys(net.stablecoins), ...Object.keys(net.swapCoins)].find((c) => c.toUpperCase() === given) ?? given;
const file = new URL('../deployments/testnet.json', import.meta.url);
const deployment = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> & {
  wasm?: Record<string, string>;
  pools?: Record<string, Record<string, unknown> & { contract?: string }>;
};

const coin = net.stablecoins[currency] ?? net.swapCoins[currency];
if (!coin?.simulated) throw new Error(`${currency} isn't a simulated testnet coin; run npm run sim:setup first`);
const POOL_CONFIG = coin.treasury ? TREASURY_CONFIG : FX_CONFIG;
// The oracle that prices the coin, and its code there: Reflector's FX feed, or a Treasury coin's own FX Feed.
const oracle = coin.oracle ?? net.oracles.fx;
const symbol = coin.fiat;

/** A new pool's first stock: some USDC and about $1,500 to $2,000 of the currency at the oracle's rate. */
const FIRST_STOCK: Record<string, [string, string]> = { ARS: ['60', '100000'], BRL: ['12', '10000'], MXN: ['12', '40000'], tUSDY: ['50', '5000'] };

async function run(op: xdr.Operation, label: string, signer = operator) {
  const server = rpcServer(net);
  const tx = new TransactionBuilder(await server.getAccount(signer.publicKey()), { fee: '1000000', networkPassphrase: net.passphrase })
    .addOperation(op)
    .setTimeout(120)
    .build();
  const result = await signAndSubmit(net, (await server.prepareTransaction(tx)) as Transaction, signer);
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
  limit_day: nativeToScVal(toStroops(POOL_CONFIG.limitDay), { type: 'i128' }),
  limit_window: nativeToScVal(toStroops(POOL_CONFIG.limitWindow), { type: 'i128' }),
  max_age: nativeToScVal(POOL_CONFIG.maxAgeSec, { type: 'u64' }),
  max_jump_bps: nativeToScVal(POOL_CONFIG.maxJumpBps, { type: 'u32' }),
  spread_bps: nativeToScVal(POOL_CONFIG.spreadBps, { type: 'u32' }),
  weekend_spread_bps: nativeToScVal(POOL_CONFIG.weekendSpreadBps, { type: 'u32' }),
});

const usdToken = tokenContract(net, 'USDC');
const localToken = new Asset(coin.code, coin.issuer).contractId(net.passphrase);

/** The coin's Stellar Asset Contract, deployed if no one has yet. */
async function ensureAssetContract() {
  const exists = await simulateRead(net, localToken, 'decimals', []).then(
    () => true,
    () => false,
  );
  if (exists) return;
  await run(Operation.createStellarAssetContract({ asset: new Asset(coin.code, coin.issuer) }), `deploy ${currency} asset contract ${localToken}`);
}

async function deploy(): Promise<string> {
  const wasm = readFileSync(new URL('../contracts/target/wasm32v1-none/release/fx_pool.wasm', import.meta.url));
  const hash = createHash('sha256').update(wasm).digest('hex');
  const upload = await run(Operation.uploadContractWasm({ wasm }), `upload fx_pool (${wasm.length} bytes)`);
  const created = await run(
    Operation.createCustomContract({
      address: new Address(operator.publicKey()),
      wasmHash: Buffer.from(hash, 'hex'),
      salt: createHash('sha256').update(`pappus-fx-pool-${currency}-${Date.now()}`).digest(),
      constructorArgs: [
        new Address(operator.publicKey()).toScVal(),
        new Address(usdToken).toScVal(),
        new Address(localToken).toScVal(),
        sym(symbol),
        new Address(oracle).toScVal(),
        config,
      ],
    }),
    `create fx-pool ${currency}`,
  );
  const contract = String(created.returnValue);
  deployment.wasm = { ...deployment.wasm, fx_pool: hash };
  deployment.pools = {
    ...deployment.pools,
    [currency]: {
      contract,
      operator: operator.publicKey(),
      usd: usdToken,
      local: localToken,
      symbol,
      oracle,
      config: POOL_CONFIG,
      upload_tx: upload.hash,
      create_tx: created.hash,
      deployedAt: new Date().toISOString(),
    },
  };
  console.log(`fx-pool ${currency} ${contract}`);
  return contract;
}

/** A stock amount: zero skips that side. */
const units = (value: string, field: string) => toUnits(value, 7, field, true);

async function stock(contract: string, usd: string, local: string) {
  const txs: Record<string, string> = {};
  if (units(usd, 'usd') > 0n) {
    const res = await run(
      Operation.invokeContractFunction({
        contract: usdToken,
        function: 'transfer',
        args: [new Address(operator.publicKey()).toScVal(), new Address(contract).toScVal(), nativeToScVal(units(usd, 'usd'), { type: 'i128' })],
      }),
      `stock ${usd} USDC`,
    );
    txs.usd = res.hash;
  }
  if (units(local, currency) > 0n) {
    // The test issuer mints straight to the pool: a contract holds a classic asset without a trustline.
    const res = await run(
      Operation.invokeContractFunction({
        contract: localToken,
        function: 'mint',
        args: [new Address(contract).toScVal(), nativeToScVal(units(local, currency), { type: 'i128' })],
      }),
      `stock ${local} ${currency}`,
      issuer,
    );
    txs.local = res.hash;
  }
  const pool = deployment.pools![currency];
  const stocked = Array.isArray(pool.stock_txs) ? (pool.stock_txs as unknown[]) : [];
  pool.stock_txs = [...stocked, { usd, [currency]: local, ...txs }];
}

const existing = deployment.pools?.[currency]?.contract;
if (flag('--config') >= 0) {
  if (!existing) throw new Error(`no ${currency} pool in deployments/testnet.json`);
  await run(Operation.invokeContractFunction({ contract: existing, function: 'set_config', args: [config] }), `set_config ${currency}`);
  deployment.pools![currency].config = POOL_CONFIG;
} else if (flag('--stock') >= 0) {
  if (!existing) throw new Error(`no ${currency} pool in deployments/testnet.json`);
  await stock(existing, args[flag('--stock') + 1] ?? '0', args[flag('--stock') + 2] ?? '0');
} else {
  await ensureAssetContract();
  const contract = await deploy();
  const [usd, local] = FIRST_STOCK[currency] ?? ['0', '0'];
  await stock(contract, usd, local);
}
writeFileSync(file, `${JSON.stringify(deployment, null, 2)}\n`);
console.log('Recorded the pool in deployments/testnet.json');
