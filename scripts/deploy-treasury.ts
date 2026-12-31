// Issue the test Treasury coin on testnet and create the FX Feed that prices it.
//
//   stellar contract build --package fx-feed            (in contracts/)
//   npm run deploy:treasury                             issue tUSDY, create the feed, copy RedStone's latest record
//   npm run deploy:pool -- --currency tUSDY             then the pool that buys and sells it
//
// tUSDY stands in for Ondo's USDY, which has no testnet issuer. The simulator's test issuer
// (derived from PAPPUS_RELAYER_SECRET) issues it. The feed re-publishes RedStone's USDY/USD
// record from Stellar mainnet on the pools' 5-minute grid. The relayer is its operator and
// copies each new record (src/feed.ts), but can't push one that is older than the last or
// moves the price more than 2%. Records it all in deployments/testnet.json under "treasury".

import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Address, Asset, Keypair, Operation, TransactionBuilder, nativeToScVal, xdr, type Transaction } from '@stellar/stellar-sdk';
import { TREASURY_COIN, network } from '../src/config.ts';
import { FEED_DECIMALS, REDSTONE_USDY, formatPrice, mirrorTreasuryPrice } from '../src/feed.ts';
import { simKeys } from '../src/simulation.ts';
import { rpcServer, signAndSubmit, simulateRead } from '../src/soroban.ts';

/**
 * The feed's terms. RedStone publishes USDY at least every 12 hours, so the feed stops an hour
 * after that. USDY's price moves about 0.01% a day, so a 2% step is far past any honest move.
 */
const FEED = { resolutionSec: 300, maxAgeSec: 13 * 3600, maxStepBps: 200 };

const net = network('testnet');
const secret = process.env.PAPPUS_RELAYER_SECRET?.trim();
if (!secret) {
  console.error('No PAPPUS_RELAYER_SECRET: run "npm run deploy" first.');
  process.exit(1);
}
const operator = Keypair.fromSecret(secret);
const { issuer } = simKeys(secret);
const file = new URL('../deployments/testnet.json', import.meta.url);
const deployment = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> & {
  wasm?: Record<string, string>;
  treasury?: Record<string, any>;
};
if (deployment.treasury?.feed?.contract) {
  console.error(`The feed is already deployed: ${deployment.treasury.feed.contract}`);
  process.exit(1);
}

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

// The coin and its Stellar Asset Contract.
const asset = new Asset(TREASURY_COIN.code, issuer.publicKey());
const coinContract = asset.contractId(net.passphrase);
const sacExists = await simulateRead(net, coinContract, 'decimals', []).then(
  () => true,
  () => false,
);
const sacTx = sacExists ? null : await run(Operation.createStellarAssetContract({ asset }), `deploy ${TREASURY_COIN.code} asset contract ${coinContract}`);

// The feed.
const wasm = readFileSync(new URL('../contracts/target/wasm32v1-none/release/fx_feed.wasm', import.meta.url));
const hash = createHash('sha256').update(wasm).digest('hex');
const upload = await run(Operation.uploadContractWasm({ wasm }), `upload fx_feed (${wasm.length} bytes)`);
const config = xdr.ScVal.scvMap([
  new xdr.ScMapEntry({ key: sym('max_age'), val: nativeToScVal(FEED.maxAgeSec, { type: 'u64' }) }),
  new xdr.ScMapEntry({ key: sym('max_step_bps'), val: nativeToScVal(FEED.maxStepBps, { type: 'u32' }) }),
]);
const created = await run(
  Operation.createCustomContract({
    address: new Address(operator.publicKey()),
    wasmHash: Buffer.from(hash, 'hex'),
    salt: createHash('sha256').update(`pappus-fx-feed-${TREASURY_COIN.symbol}-${Date.now()}`).digest(),
    constructorArgs: [
      new Address(operator.publicKey()).toScVal(),
      sym(TREASURY_COIN.symbol),
      nativeToScVal(FEED_DECIMALS, { type: 'u32' }),
      nativeToScVal(FEED.resolutionSec, { type: 'u32' }),
      xdr.ScVal.scvVec([sym('Pushed')]),
      config,
    ],
  }),
  'create fx-feed USDY',
);
const feed = String(created.returnValue);
console.log(`fx-feed ${feed}`);

deployment.wasm = { ...deployment.wasm, fx_feed: hash };
deployment.treasury = {
  coin: {
    code: TREASURY_COIN.code,
    issuer: issuer.publicKey(),
    contract: coinContract,
    stands_in_for: { code: REDSTONE_USDY.code, issuer: REDSTONE_USDY.issuer, network: 'mainnet' },
    ...(sacTx ? { asset_contract_tx: sacTx.hash } : {}),
  },
  feed: {
    contract: feed,
    operator: operator.publicKey(),
    symbol: TREASURY_COIN.symbol,
    decimals: FEED_DECIMALS,
    source: { name: 'RedStone USDY/USD', network: 'mainnet', contract: REDSTONE_USDY.contract, asset: REDSTONE_USDY.asset, mode: 'Pushed' },
    config: FEED,
    upload_tx: upload.hash,
    create_tx: created.hash,
    deployedAt: new Date().toISOString(),
  },
};
writeFileSync(file, `${JSON.stringify(deployment, null, 2)}\n`);

// The first record, copied the way the keeper copies every one after it.
const pushed = await mirrorTreasuryPrice();
if (!pushed) throw new Error('could not copy RedStone’s USDY record into the feed; run the deploy again after checking the RPC');
deployment.treasury.feed.first_push_tx = pushed;
const held = (await simulateRead(net, feed, 'source_price', [])) as { price: bigint; timestamp: bigint };
console.log(`feed holds $${formatPrice(BigInt(held.price))} from ${new Date(Number(held.timestamp) * 1000).toISOString()}`);
writeFileSync(file, `${JSON.stringify(deployment, null, 2)}\n`);
console.log('Recorded the coin and feed in deployments/testnet.json. Next: npm run deploy:pool -- --currency tUSDY');
