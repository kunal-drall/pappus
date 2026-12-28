// An agent key that converts, on testnet, through the HTTP API.
//
//   npm run demo:agent-swaps
//
// A new Pappus Account (contract v4) with a post-quantum owner key made here and
// never sent anywhere. The owner names the FX Router and its pools (set_swaps) and
// grants an agent key 10 USDC a day, at most 4 per move, paying only one supplier.
// The agent converts USDC to pesos into the account, then pays the supplier an exact
// amount of reais from USDC (two pools, the router between them). It is refused for
// paying someone off its list, for one move over its cap, for going over the day and
// for selling a coin it wasn't granted. Each swap counts against its USDC limit once.
// (Naming a pool the owner didn't allow is refused too; the contract tests show it,
// since the API only ever builds routes through the FX Pools.)
//
// Writes the transaction hashes to deployments/testnet-agent-swaps.json.

import { readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { Keypair } from '@stellar/stellar-sdk';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import { network } from '../src/config.ts';
import { startServer } from '../src/server.ts';

const net = network('testnet');
if (!process.env.PAPPUS_RELAYER_SECRET?.trim()) {
  console.error('No PAPPUS_RELAYER_SECRET: run "npm run deploy" first.');
  process.exit(1);
}
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const swaps = JSON.parse(readFileSync(new URL('../deployments/testnet-swaps.json', import.meta.url), 'utf8')) as { supplier: string };

let base = '';
async function api<T = Record<string, unknown>>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(base + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json()) as T };
}

type Leg = { asset: string; amount: string };
type Prepared = { payload: string; authEntry: string; validUntilLedger: number; quote?: { sell: Leg; buy: Leg; minReceived?: Leg } };
type Signer = { type: 'owner'; secretKey: Uint8Array } | { type: 'agent'; key: Keypair };
type Result = { status: number; body: Record<string, unknown>; quote?: Prepared['quote'] };

/** prepare -> sign on this device -> submit */
async function call(account: string, action: Record<string, unknown>, signer: Signer): Promise<Result> {
  const prep = await api<Prepared & { error?: { code: string } }>('POST', `/v1/accounts/${account}/calls`, { action });
  if (prep.status !== 200) return prep as unknown as Result;
  const payload = Buffer.from(prep.body.payload, 'hex');
  const signature =
    signer.type === 'owner'
      ? { type: 'owner', signature: hex(ml_dsa44.sign(payload, signer.secretKey)) }
      : { type: 'agent', publicKey: hex(signer.key.rawPublicKey()), signature: hex(signer.key.sign(payload)) };
  const sent = await api('POST', `/v1/accounts/${account}/calls/submit`, {
    authEntry: prep.body.authEntry,
    validUntilLedger: prep.body.validUntilLedger,
    signature,
  });
  return { ...sent, quote: prep.body.quote };
}

const trim = (amount: string) => amount.replace(/\.?0+$/, '');
const show = (label: string, r: Result) => {
  const err = r.body.error as { code: string; message: string } | undefined;
  const q = r.quote ? ` (${trim(r.quote.sell.amount)} ${r.quote.sell.asset} for ${trim(r.quote.buy.amount)} ${r.quote.buy.asset})` : '';
  console.log(`${label}: ${r.status === 200 ? `ok ${r.body.hash ?? ''}${q}` : `refused ${err?.code} (${err?.message})`}`);
  return r;
};

const server = await startServer(0);
base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const owner = ml_dsa44.keygen(crypto.getRandomValues(new Uint8Array(32)));
const created = await api<{ address: string; txHash: string }>('POST', '/v1/accounts', { ownerPublicKey: hex(owner.publicKey) });
if (created.status !== 200) throw new Error(JSON.stringify(created.body));
const account = created.body.address;
console.log(`account ${account} (created in ${created.body.txHash})`);
const drip = await api('POST', '/v1/faucet', { account });
console.log(`faucet: ${drip.status === 200 ? 'ok' : JSON.stringify(drip.body)}`);

const ownerSigner: Signer = { type: 'owner', secretKey: owner.secretKey };
const agent = Keypair.random();
const agentSigner: Signer = { type: 'agent', key: agent };
const supplier = swaps.supplier;

const route = show('owner (ML-DSA) lets agents swap through the FX Router and its pools', await call(account, { type: 'set_swaps' }, ownerSigner));
const added = show(
  'owner adds agent: 10 USDC a day, at most 4 per move, pays only the supplier',
  await call(account, { type: 'add_agent', agent: hex(agent.rawPublicKey()), limits: { USDC: { perPeriod: '10', perTx: '4' } }, recipients: [supplier], expiresInDays: 7 }, ownerSigner),
);
const swap = (sell: string, buy: string, terms: Record<string, string>) => ({ type: 'swap', sell, buy, ...terms });
const convert = show('agent converts 4 USDC to ARS, into the account', await call(account, swap('USDC', 'ARS', { amount: '4' }), agentSigner));
const pays = show('agent pays the supplier exactly 10 BRL from USDC', await call(account, swap('USDC', 'BRL', { buyAmount: '10', to: supplier }), agentSigner));
// A recipient that can hold anything but isn't on the agent's list: a contract address,
// so the coin would arrive and only the account's own rule refuses it.
const stranger = net.guardContract ?? net.swapRouter!;
const wrongTo = show('agent tries to pay 1 USDC of ARS to a contract not on its list', await call(account, swap('USDC', 'ARS', { amount: '1', to: stranger }), agentSigner));
const overPerTx = show('agent tries to convert 5 USDC in one go (cap is 4)', await call(account, swap('USDC', 'ARS', { amount: '5' }), agentSigner));
const more = show('agent converts 4 more USDC (about 9.8 of 10 used today)', await call(account, swap('USDC', 'ARS', { amount: '4' }), agentSigner));
const overDay = show('agent tries 1 more USDC', await call(account, swap('USDC', 'ARS', { amount: '1' }), agentSigner));
const wrongCoin = show('agent tries to sell its ARS (not granted)', await call(account, swap('ARS', 'USDC', { amount: '100' }), agentSigner));
const view = await api<{ status: string; limits: Array<{ token: string; spent: string; remaining: string }> }>('GET', `/v1/accounts/${account}/agents/${hex(agent.rawPublicKey())}`);
const usdc = view.body.limits?.find((l) => l.token === 'USDC');
console.log(`agent status: ${view.body.status}, USDC spent ${usdc?.spent} of 10, ${usdc?.remaining} left`);
const final = await api('GET', `/v1/accounts/${account}`);
console.log('balances', JSON.stringify(final.body.balances));

const code = (r: Result) => (r.body.error as { code: string } | undefined)?.code ?? null;
const result = (r: Result) => r.body.hash ?? code(r);
const proof = {
  network: 'testnet',
  ranAt: new Date().toISOString(),
  account,
  version: final.body.version,
  created: created.body.txHash,
  router: net.swapRouter,
  pools: net.swapPools,
  supplier,
  setSwaps: result(route),
  addAgent: result(added),
  policy: { token: 'USDC', perPeriod: '10', perTx: '4', recipients: 1, expiresInDays: 7 },
  agentConverts: { tx: result(convert), sold: convert.quote?.sell ?? null, bought: convert.quote?.buy ?? null },
  agentPaysSupplier: { tx: result(pays), sold: pays.quote?.sell ?? null, delivered: pays.quote?.buy ?? null },
  agentConvertsMore: { tx: result(more), sold: more.quote?.sell ?? null, bought: more.quote?.buy ?? null },
  agentWrongRecipient: code(wrongTo),
  agentOverPerTx: code(overPerTx),
  agentOverLimit: code(overDay),
  agentWrongCoin: code(wrongCoin),
  agentSpentUsdc: usdc?.spent ?? null,
  finalBalances: final.body.balances,
};
writeFileSync(new URL('../deployments/testnet-agent-swaps.json', import.meta.url), `${JSON.stringify(proof, null, 2)}\n`);
console.log('\nWrote deployments/testnet-agent-swaps.json');
server.close();
