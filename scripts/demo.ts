// End-to-end demo against real networks, through the HTTP API.
//
//   npm run demo                 everything below
//   npm run demo -- --fund-relayer   only top up the relayer's test USDC
//
// 1. Mainnet: a guarded USDC -> EURC quote from live Reflector prices and DEX liquidity.
// 2. Testnet: a guarded path payment the network itself refuses (op_under_dest_min),
//    because testnet EURC liquidity is far below the oracle price.
// 3. Testnet: a post-quantum Pappus Account (contract v2). The owner key (ML-DSA-44) is
//    made here and never sent anywhere. An agent key gets 10 USDC a day, at most 5 per
//    payment, only to one recipient. It spends, then is refused for going over the day,
//    over the per-payment cap, to a recipient not on its list, and in a token it wasn't
//    given. A second agent can't remove the first but can remove itself. The owner's
//    revoke_all switches every agent off at once.
//
// Writes the transaction hashes to deployments/testnet-demo.json.

import { writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { Asset, Keypair, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import { network } from '../src/config.ts';
import { loadAccount, balanceOf, stellarDexRoutes } from '../src/horizon.ts';
import { fromStroops, toStroops } from '../src/amount.ts';
import { startServer } from '../src/server.ts';

const net = network('testnet');
const secret = process.env.PAPPUS_RELAYER_SECRET?.trim();
if (!secret) {
  console.error('No PAPPUS_RELAYER_SECRET: run "npm run deploy" first.');
  process.exit(1);
}
const relayer = Keypair.fromSecret(secret);
const proof: Record<string, unknown> = { network: 'testnet', ranAt: new Date().toISOString() };
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const step = (title: string) => console.log(`\n=== ${title}`);

// ---------------------------------------------------------------------------
// Classic helpers (relayer's own trustlines and test USDC)
// ---------------------------------------------------------------------------

async function submitClassic(ops: ReturnType<typeof Operation.changeTrust>[]) {
  const acct = await loadAccount(net, relayer.publicKey());
  if (!acct) throw new Error('relayer account missing');
  const { Account } = await import('@stellar/stellar-sdk');
  const builder = new TransactionBuilder(new Account(relayer.publicKey(), acct.sequence), {
    fee: '10000',
    networkPassphrase: net.passphrase,
  });
  for (const op of ops) builder.addOperation(op);
  const tx = builder.setTimeout(60).build();
  tx.sign(relayer);
  const res = await fetch(new URL('/transactions', net.horizonUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ tx: tx.toXDR() }),
  });
  const body = (await res.json()) as { hash?: string; extras?: { result_codes?: unknown } };
  return { ok: res.ok, hash: body.hash ?? Buffer.from(tx.hash()).toString('hex'), codes: body.extras?.result_codes };
}

async function fundRelayer() {
  const usdc = net.stablecoins.USDC;
  const eurc = net.stablecoins.EURC;
  const acct = await loadAccount(net, relayer.publicKey());
  if (!acct) throw new Error('relayer account missing');
  const ops = [usdc, eurc]
    .filter((c) => balanceOf(acct, c) === null)
    .map((c) => Operation.changeTrust({ asset: new Asset(c.code, c.issuer) }));
  if (ops.length) console.log('trustlines', (await submitClassic(ops)).hash);
  const held = balanceOf((await loadAccount(net, relayer.publicKey()))!, usdc) ?? 0n;
  if (held >= toStroops('200')) return console.log(`relayer holds ${fromStroops(held)} test USDC`);
  const quote = await fetch(
    `${net.horizonUrl}/paths/strict-send?source_asset_type=native&source_amount=500&destination_assets=${usdc.code}:${usdc.issuer}`,
  ).then((r) => r.json() as Promise<{ _embedded: { records: Array<{ destination_amount: string }> } }>);
  const best = quote._embedded.records[0]?.destination_amount;
  if (!best) throw new Error('no XLM -> USDC route on testnet');
  const buy = await submitClassic([
    Operation.pathPaymentStrictSend({
      sendAsset: Asset.native(),
      sendAmount: '500',
      destination: relayer.publicKey(),
      destAsset: new Asset(usdc.code, usdc.issuer),
      destMin: fromStroops((toStroops(best) * 9n) / 10n),
      path: [],
    }) as unknown as ReturnType<typeof Operation.changeTrust>,
  ]);
  console.log(`bought ~${best} test USDC with 500 XLM`, buy.hash, buy.ok ? '' : JSON.stringify(buy.codes));
}

// ---------------------------------------------------------------------------
// API client
// ---------------------------------------------------------------------------

let base = '';
async function api<T = Record<string, unknown>>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(base + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json()) as T };
}

type Prepared = { payload: string; authEntry: string; validUntilLedger: number };
type Signer = { type: 'owner'; secretKey: Uint8Array } | { type: 'agent'; key: Keypair };

/** prepare -> sign on this device -> submit */
async function call(account: string, action: Record<string, unknown>, signer: Signer) {
  const prep = await api<Prepared & { error?: { code: string } }>('POST', `/v1/accounts/${account}/calls`, { action });
  if (prep.status !== 200) return prep;
  const payload = Buffer.from(prep.body.payload, 'hex');
  const signature =
    signer.type === 'owner'
      ? { type: 'owner', signature: hex(ml_dsa44.sign(payload, signer.secretKey)) }
      : { type: 'agent', publicKey: hex(signer.key.rawPublicKey()), signature: hex(signer.key.sign(payload)) };
  return api('POST', `/v1/accounts/${account}/calls/submit`, {
    authEntry: prep.body.authEntry,
    validUntilLedger: prep.body.validUntilLedger,
    signature,
  });
}

const show = (label: string, r: { status: number; body: Record<string, unknown> }) => {
  const err = r.body.error as { code: string; message: string } | undefined;
  console.log(`${label}: ${r.status === 200 ? `ok ${r.body.hash ?? ''}` : `refused ${err?.code} (${err?.message})`}`);
  return r;
};

// ---------------------------------------------------------------------------

async function main() {
  if (process.argv.includes('--fund-relayer')) return fundRelayer();

  const server = await startServer(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  step('1. Mainnet guarded quote: 1,000 USDC -> EURC');
  const q = await api('POST', '/v1/quotes', { network: 'mainnet', from: 'USDC', to: 'EURC', amount: '1000' });
  const ref = q.body.reference as { rate: string; feeds: Array<{ name: string; rate: string }> };
  console.log(`reference ${ref.rate} (${ref.feeds.map((f) => `${f.name} ${f.rate}`).join(', ')})`);
  console.log(`verdict ${q.body.verdict}; best ${(q.body.best as { amountOut: string } | null)?.amountOut} EURC; floor ${q.body.minOut}`);
  proof.mainnetQuote = { verdict: q.body.verdict, reference: ref.rate, minOut: q.body.minOut, best: q.body.best, at: q.body.quotedAt };

  step('2. Testnet: the network refuses a bad fill');
  await fundRelayer();
  const tq = await api('POST', '/v1/quotes', { network: 'testnet', from: 'USDC', to: 'EURC', amount: '10' });
  console.log(`guard contract reference ${(tq.body.reference as { rate: string }).rate}; floor ${tq.body.minOut} EURC; verdict ${tq.body.verdict}`);
  const routes = await stellarDexRoutes(net, net.stablecoins.USDC, net.stablecoins.EURC, toStroops('10'));
  console.log(`testnet DEX would pay ${routes[0] ? fromStroops(routes[0].amountOut) : 'nothing'} EURC for 10 USDC`);
  // Submit anyway with destMin = floor, to get an on-chain record of the refusal.
  const { buildGuardedPathPayment } = await import('../src/payments.ts');
  const acct = (await loadAccount(net, relayer.publicKey()))!;
  const tx = buildGuardedPathPayment(net, {
    source: relayer.publicKey(),
    sequence: acct.sequence,
    destination: relayer.publicKey(),
    from: net.stablecoins.USDC,
    to: net.stablecoins.EURC,
    amountIn: toStroops('10'),
    destMin: toStroops(String(tq.body.minOut)),
    path: routes[0]?.path ?? [],
  });
  tx.sign(relayer);
  const refused = await api('POST', '/v1/transactions', { network: 'testnet', xdr: tx.toXDR() });
  const details = (refused.body.error as { details?: { hash: string; resultCodes: unknown } })?.details;
  console.log(`submitted: ${refused.status === 200 ? 'SETTLED (unexpected)' : 'failed on-chain'} ${JSON.stringify(details?.resultCodes)}`);
  console.log(`tx ${details?.hash ?? refused.body.hash}`);
  proof.guardRefusal = { tx: details?.hash ?? refused.body.hash, resultCodes: details?.resultCodes ?? null, floor: tq.body.minOut };

  step('3. Post-quantum account with an AI agent key');
  const owner = ml_dsa44.keygen(crypto.getRandomValues(new Uint8Array(32)));
  console.log(`owner key: ML-DSA-44, public ${owner.publicKey.length} bytes (secret stays in this process)`);
  const created = await api<{ address: string; txHash: string }>('POST', '/v1/accounts', { ownerPublicKey: hex(owner.publicKey) });
  if (created.status !== 200) throw new Error(JSON.stringify(created.body));
  const account = created.body.address;
  console.log(`account ${account} (created in ${created.body.txHash})`);
  const drip = await api('POST', '/v1/faucet', { account });
  show('faucet 25 USDC + 5 XLM', drip);

  const agent = Keypair.random();
  const helper = Keypair.random();
  // A recipient that can hold USDC but isn't on the agent's list. A contract address
  // always can, so the token accepts the transfer and the account's own rule refuses it.
  const stranger = net.guardContract ?? Keypair.random().publicKey();
  const ownerSigner: Signer = { type: 'owner', secretKey: owner.secretKey };
  const agentSigner: Signer = { type: 'agent', key: agent };
  const helperSigner: Signer = { type: 'agent', key: helper };
  const policy = { limits: { USDC: { perPeriod: '10', perTx: '5' } }, periodHours: 24, recipients: [relayer.publicKey()], expiresInDays: 7 };
  const added = show(
    'owner (ML-DSA) adds agent: 10 USDC a day, at most 5 per payment, one recipient, 7 days',
    await call(account, { type: 'add_agent', agent: hex(agent.rawPublicKey()), ...policy }, ownerSigner),
  );
  const pay = (amount: string, token = 'USDC', to = relayer.publicKey()) => ({ type: 'transfer', token, to, amount });
  const spend1 = show('agent pays 4 USDC', await call(account, pay('4'), agentSigner));
  const spend2 = show('agent pays 5 USDC', await call(account, pay('5'), agentSigner));
  const over = show('agent tries 3 more USDC (9 of 10 spent today)', await call(account, pay('3'), agentSigner));
  const overPerTx = show('agent tries one 6 USDC payment (cap is 5)', await call(account, pay('6'), agentSigner));
  const wrongRecipient = show('agent tries 1 USDC to a contract not on its list', await call(account, pay('1', 'USDC', stranger), agentSigner));
  const wrongToken = show('agent tries 1 XLM (not granted)', await call(account, pay('1', 'XLM'), agentSigner));
  const ownerPay = show('owner (ML-DSA) pays 3 USDC, no limit', await call(account, pay('3'), ownerSigner));
  const agentView = await api<{ status: string; window: { end: string }; limits: Array<{ spent: string; remaining: string }> }>(
    'GET',
    `/v1/accounts/${account}/agents/${hex(agent.rawPublicKey())}`,
  );
  console.log(`agent status: ${agentView.body.status}, spent ${agentView.body.limits?.[0]?.spent}, resets ${agentView.body.window?.end}`);

  const addedHelper = show(
    'owner adds a second agent: 2 USDC a day, 1 day',
    await call(account, { type: 'add_agent', agent: hex(helper.rawPublicKey()), limits: { USDC: '2' }, expiresInDays: 1 }, ownerSigner),
  );
  const removesOther = show(
    'second agent tries to remove the first',
    await call(account, { type: 'remove_agent', agent: hex(agent.rawPublicKey()) }, helperSigner),
  );
  const removesItself = show(
    'second agent removes itself',
    await call(account, { type: 'remove_agent', agent: hex(helper.rawPublicKey()) }, helperSigner),
  );
  const afterSelfRemoval = show('removed agent tries 1 USDC', await call(account, pay('1'), helperSigner));
  const revokeAll = show('owner revokes all agents (kill switch)', await call(account, { type: 'revoke_all' }, ownerSigner));
  const afterRevoke = show('first agent tries 1 USDC after revoke_all', await call(account, pay('1'), agentSigner));
  const final = await api('GET', `/v1/accounts/${account}`);
  console.log('balances', JSON.stringify(final.body.balances));

  const code = (r: { body: Record<string, unknown> }) => (r.body.error as { code: string } | undefined)?.code ?? null;
  const result = (r: { body: Record<string, unknown> }) => r.body.hash ?? code(r);
  proof.account = {
    address: account,
    version: final.body.version,
    created: created.body.txHash,
    faucet: result(drip),
    policy: { token: 'USDC', perPeriod: '10', perTx: '5', periodHours: 24, recipients: policy.recipients.length, expiresInDays: 7 },
    addAgent: result(added),
    agentSpend4: result(spend1),
    agentSpend5: result(spend2),
    agentOverLimit: code(over),
    agentOverPerTx: code(overPerTx),
    agentWrongRecipient: code(wrongRecipient),
    agentWrongToken: code(wrongToken),
    ownerSpend3: result(ownerPay),
    addSecondAgent: result(addedHelper),
    agentRemovesOther: code(removesOther),
    agentRemovesItself: result(removesItself),
    removedAgentPays: code(afterSelfRemoval),
    revokeAll: result(revokeAll),
    // Kept for pages that read the v1 run: the owner's revocation, now revoke_all.
    removeAgent: result(revokeAll),
    revokedAgent: code(afterRevoke),
    finalBalances: final.body.balances,
  };
  writeFileSync(new URL('../deployments/testnet-demo.json', import.meta.url), `${JSON.stringify(proof, null, 2)}\n`);
  console.log('\nWrote deployments/testnet-demo.json');
  server.close();
}

await main();
