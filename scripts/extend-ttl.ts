// Keeps the testnet deployment's ledger entries alive: every contract instance (the reserves,
// their coins, and the Treasury coin and its feed included), every uploaded wasm (Pappus
// Accounts are created from pq_account's, and older ones still run the previous version), the
// guard's pairs, and the accounts from the recorded runs, which npm run verify checks.
// Soroban archives an entry whose TTL runs out, and a read-only call never extends one, so
// a deployment that is only read would go dark. Run it every month or two:
//
//   npm run ttl                 show how long each entry has left
//   npm run ttl -- --extend     extend whatever has under 60 days to 90 days (the relayer pays)

import { existsSync, readFileSync } from 'node:fs';
import { Account, Contract, Keypair, Operation, SorobanDataBuilder, TransactionBuilder, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { network } from '../src/config.ts';
import { rpcServer, signAndSubmit } from '../src/soroban.ts';

const DAY_LEDGERS = 17_280;
const EXTEND_BELOW = DAY_LEDGERS * 60;
const EXTEND_TO = DAY_LEDGERS * 90;

const net = network('testnet');
const server = rpcServer(net);
const deployment = JSON.parse(readFileSync(new URL('../deployments/testnet.json', import.meta.url), 'utf8')) as {
  wasm: Record<string, string>;
  guard?: { contract: string; set_pair_txs?: Record<string, unknown> };
  hedge?: { contract: string };
  pools?: Record<string, { contract: string }>;
  router?: { contract: string };
  router_previous?: Array<{ contract: string; wasm?: string }>;
  reserves?: Record<string, { contract: string; coin?: { contract?: string } }>;
  treasury?: { coin?: { code?: string; contract?: string }; feed?: { contract?: string } };
  pq_account_previous?: Array<{ wasm: string }>;
};
// The account from the recorded demo run, which the README and landing page link to.
const demoFile = new URL('../deployments/testnet-demo.json', import.meta.url);
const demo = existsSync(demoFile) ? (JSON.parse(readFileSync(demoFile, 'utf8')) as { account?: { address?: string } }) : {};
// The account from the agent-swaps run (an agent converting and paying a supplier).
const agentFile = new URL('../deployments/testnet-agent-swaps.json', import.meta.url);
const agent = existsSync(agentFile) ? (JSON.parse(readFileSync(agentFile, 'utf8')) as { account?: string }) : {};

const entries: Array<{ name: string; key: xdr.LedgerKey }> = [];
const contracts: Record<string, string> = {};
if (deployment.guard) contracts['fx-guard'] = deployment.guard.contract;
if (deployment.hedge) contracts['fx-hedge'] = deployment.hedge.contract;
for (const [code, pool] of Object.entries(deployment.pools ?? {})) contracts[`fx-pool ${code}`] = pool.contract;
for (const [code, reserve] of Object.entries(deployment.reserves ?? {})) {
  contracts[`fx-reserve ${code}`] = reserve.contract;
  if (reserve.coin?.contract) contracts[`${code} coin`] = reserve.coin.contract;
}
if (deployment.router) contracts['fx-router'] = deployment.router.contract;
// The Treasury coin's price feed keeps its records in its instance; the coin is the test USDY.
if (deployment.treasury?.feed?.contract) contracts['fx-feed'] = deployment.treasury.feed.contract;
if (deployment.treasury?.coin?.contract) contracts[`${deployment.treasury.coin.code ?? 'treasury'} coin`] = deployment.treasury.coin.contract;
// Earlier routers keep running for anyone who calls them; the README links their swaps.
for (const [i, r] of (deployment.router_previous ?? []).entries()) contracts[`fx-router v${i + 1}`] = r.contract;
if (demo.account?.address) contracts['demo account'] = demo.account.address;
if (agent.account) contracts['agent-swaps account'] = agent.account;
for (const [name, id] of Object.entries(contracts)) entries.push({ name: `${name} instance`, key: new Contract(id).getFootprint() });
// Accounts created before an upgrade still run the wasm they were created from.
const wasms = {
  ...deployment.wasm,
  ...Object.fromEntries((deployment.pq_account_previous ?? []).map((p, i) => [`pq_account v${i + 1}`, p.wasm])),
  ...Object.fromEntries((deployment.router_previous ?? []).flatMap((r, i) => (r.wasm ? [[`fx_router v${i + 1}`, r.wasm]] : []))),
};
for (const [name, hash] of Object.entries(wasms)) {
  entries.push({ name: `${name} wasm`, key: xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(hash, 'hex') })) });
}
if (deployment.guard) {
  for (const pair of Object.keys(deployment.guard.set_pair_txs ?? {})) {
    const [from, to] = pair.split('->');
    const key = xdr.ScVal.scvVec([nativeToScVal('Pair', { type: 'symbol' }), nativeToScVal(from, { type: 'symbol' }), nativeToScVal(to, { type: 'symbol' })]);
    entries.push({
      name: `fx-guard pair ${pair}`,
      key: xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({ contract: new Contract(deployment.guard.contract).address().toScAddress(), key, durability: xdr.ContractDataDurability.persistent }),
      ),
    });
  }
}

const latest = (await server.getLatestLedger()).sequence;
const found = await server.getLedgerEntries(...entries.map((e) => e.key));
const live = new Map(found.entries.map((e) => [e.key.toXDR('base64'), e.liveUntilLedgerSeq ?? 0]));
const due: xdr.LedgerKey[] = [];
for (const e of entries) {
  const until = live.get(e.key.toXDR('base64'));
  if (until === undefined) {
    console.log(`${e.name.padEnd(28)} missing or archived`);
    continue;
  }
  const left = until - latest;
  console.log(`${e.name.padEnd(28)} ${(left / DAY_LEDGERS).toFixed(1).padStart(6)} days left`);
  if (left < EXTEND_BELOW) due.push(e.key);
}

if (!process.argv.includes('--extend')) {
  console.log(due.length ? `\n${due.length} entries have under 60 days. Run with --extend to extend them.` : '\nNothing is due.');
  process.exit(0);
}
if (!due.length) {
  console.log('\nNothing is due.');
  process.exit(0);
}
const secret = process.env.PAPPUS_RELAYER_SECRET?.trim();
if (!secret) {
  console.error('No PAPPUS_RELAYER_SECRET: run "npm run deploy" first.');
  process.exit(1);
}
const payer = Keypair.fromSecret(secret);
const source = await server.getAccount(payer.publicKey());
const tx = new TransactionBuilder(new Account(source.accountId(), source.sequenceNumber()), { fee: '1000000', networkPassphrase: net.passphrase })
  .addOperation(Operation.extendFootprintTtl({ extendTo: EXTEND_TO }))
  .setSorobanData(new SorobanDataBuilder().setReadOnly(due).build())
  .setTimeout(60)
  .build();
const prepared = await server.prepareTransaction(tx);
const sent = await signAndSubmit(net, prepared, payer);
console.log(`\nExtended ${due.length} entries to 90 days: ${sent.hash}`);
