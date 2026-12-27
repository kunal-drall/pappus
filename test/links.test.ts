// Payment links: a price, a hosted checkout, and payments followed back to the workspace.
// Horizon is stood in for; conversions are covered by the floor sizing in cashout.test.ts.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, Networks, Operation, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { closeDatabase, get, openDatabase, run, useDatabase } from '../src/db.ts';
import { network } from '../src/config.ts';
import { createLink, getLink, linkPayment, listLinks, updateLink } from '../src/links.ts';
import { paymentJson } from '../src/ledger.ts';

const USDC = network('testnet').stablecoins.USDC;
const merchant = Keypair.random().publicKey();
const payer = Keypair.random().publicKey();
const payer2 = Keypair.random().publicKey();
const noTrust = Keypair.random().publicKey();
const keyA = { workspaceId: 'ws_shop', mode: 'test' as const };
const keyB = { workspaceId: 'ws_other', mode: 'test' as const };
let payerBalance = '100.0000000';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const usdcLine = (balance: string) => ({ asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC.issuer, balance });

const realFetch = globalThis.fetch;
before(() => {
  useDatabase(openDatabase(':memory:'));
  run("INSERT INTO workspaces (id, name, created_at) VALUES ('ws_shop', 'Corner Bakery', 0), ('ws_other', 'Other', 0)");
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.host === 'horizon-testnet.stellar.org' && url.pathname.startsWith('/accounts/')) {
      const id = url.pathname.split('/')[2];
      if (id === merchant) return json({ sequence: '10', balances: [usdcLine('0.0000000')] });
      if (id === payer || id === payer2) return json({ sequence: '20', balances: [usdcLine(payerBalance)] });
      if (id === noTrust) return json({ sequence: '30', balances: [{ asset_type: 'native', balance: '50' }] });
      return json({ status: 404 }, 404);
    }
    return new Response('not stubbed', { status: 599 });
  }) as typeof fetch;
});
after(() => {
  globalThis.fetch = realFetch;
  closeDatabase();
});

const base = { label: 'Sourdough subscription', amount: '25', currency: 'USDC', destination: merchant };

test('a link needs a label, a price, a coin and an account that can receive it', async () => {
  await assert.rejects(createLink(keyA, { ...base, label: '' }), { code: 'INVALID_LABEL' });
  await assert.rejects(createLink(keyA, { ...base, label: 'x'.repeat(61) }), { code: 'INVALID_LABEL' });
  await assert.rejects(createLink(keyA, { ...base, amount: '0' }), { code: 'INVALID_AMOUNT' });
  await assert.rejects(createLink(keyA, { ...base, amount: '2000000' }), { code: 'INVALID_AMOUNT' });
  await assert.rejects(createLink(keyA, { ...base, currency: 'DOGE' }), { code: 'UNSUPPORTED_ASSET' });
  await assert.rejects(createLink(keyA, { ...base, destination: 'CABC' }), { code: 'INVALID_ACCOUNT' });
  await assert.rejects(createLink(keyA, { ...base, destination: Keypair.random().publicKey() }), { code: 'DESTINATION_NOT_FOUND' });
  await assert.rejects(createLink(keyA, { ...base, destination: noTrust }), { code: 'DESTINATION_NO_TRUSTLINE' });
  await assert.rejects(createLink(keyA, { ...base, returnUrl: 'http://example.com' }), { code: 'INVALID_RETURN_URL' });
  await assert.rejects(createLink(keyA, { ...base, memo: 'x'.repeat(29) }), { code: 'INVALID_MEMO' });
  await assert.rejects(createLink(keyA, { ...base, network: 'mainnet' }), { code: 'KEY_MODE_MISMATCH' });
});

test('the checkout sees the price and the merchant, not the workspace record', async () => {
  const link = await createLink(keyA, { ...base, description: 'Two loaves a week', returnUrl: 'https://bakery.example/thanks' });
  assert.match(link.id, /^pl_[A-Za-z0-9]{16}$/);
  assert.match(link.url, new RegExp(`/pay/${link.id}$`));
  assert.equal(link.amount, '25.0000000');
  assert.equal(link.destination, merchant);
  assert.deepEqual(link.paid, { count: 0, total: '0.0000000' });

  const publicView = getLink(link.id, null) as Record<string, unknown>;
  assert.equal(publicView.merchant, 'Corner Bakery');
  assert.equal(publicView.currency, 'USDC');
  assert.equal(publicView.returnUrl, 'https://bakery.example/thanks');
  assert.equal('destination' in publicView, false, 'the full address stays with the workspace');
  assert.equal(publicView.destinationHint, `${merchant.slice(0, 4)}…${merchant.slice(-4)}`);
  assert.equal('destination' in (getLink(link.id, keyB) as Record<string, unknown>), false, 'another workspace gets the public view');
  assert.equal((getLink(link.id, keyA) as Record<string, unknown>).destination, merchant);
});

test('paying in the link coin builds a payment whose floor is the price', async () => {
  const link = await createLink(keyA, { ...base, memo: 'order-17' });
  const built = await linkPayment(link.id, { source: payer });
  assert.deepEqual(built.pays, { coin: 'USDC', amount: '25.0000000' });
  assert.equal(built.receives.atLeast, '25.0000000');

  const tx = TransactionBuilder.fromXDR(built.xdr, Networks.TESTNET) as Transaction;
  assert.equal(tx.source, payer);
  assert.equal(tx.memo.type, 'text');
  assert.equal(Buffer.from(tx.memo.value as Uint8Array).toString('utf8'), 'order-17');
  const op = tx.operations[0] as Operation.PathPaymentStrictSend;
  assert.equal(op.type, 'pathPaymentStrictSend');
  assert.equal(op.destination, merchant);
  assert.equal(op.sendAmount, '25.0000000');
  assert.equal(op.destMin, '25.0000000', 'the network refuses to deliver less than the price');
  assert.equal(op.path.length, 0);

  // The payment belongs to the link's workspace, so its outcome reaches that workspace.
  const row = get<Record<string, unknown>>('SELECT * FROM payments WHERE id = ?', built.hash)!;
  assert.equal(row.workspace_id, 'ws_shop');
  assert.equal(row.link_id, link.id);
  assert.equal(row.status, 'created');
  assert.equal(paymentJson(row as never).paymentLink, link.id);
});

test('what the payer lacks is said before anything is signed', async () => {
  const link = await createLink(keyA, base);
  await assert.rejects(linkPayment(link.id, { source: noTrust }), { code: 'SOURCE_NO_TRUSTLINE' });
  await assert.rejects(linkPayment(link.id, { source: Keypair.random().publicKey() }), { code: 'SOURCE_NOT_FOUND' });
  await assert.rejects(linkPayment(link.id, { source: 'nope' }), { code: 'INVALID_ACCOUNT' });
  await assert.rejects(linkPayment(link.id, { source: payer, from: 'DOGE' }), { code: 'UNSUPPORTED_ASSET' });
  payerBalance = '3.0000000';
  await assert.rejects(linkPayment(link.id, { source: payer }), { code: 'INSUFFICIENT_BALANCE' });
  payerBalance = '100.0000000';
  await assert.rejects(linkPayment('pl_doesnotexist1234', { source: payer }), { code: 'LINK_NOT_FOUND' });
});

test('a switched-off link takes no payments; only its own workspace can switch it', async () => {
  const link = await createLink(keyA, base);
  assert.throws(() => updateLink(keyB, link.id, { active: false }), { code: 'LINK_NOT_FOUND' });
  assert.throws(() => updateLink({ ...keyA, mode: 'live' }, link.id, { active: false }), { code: 'LINK_NOT_FOUND' });
  assert.throws(() => updateLink(keyA, link.id, { active: 'no' }), { code: 'INVALID_ARGUMENTS' });
  const off = updateLink(keyA, link.id, { active: false, label: 'Old price' });
  assert.equal(off.active, false);
  assert.equal(off.label, 'Old price');
  await assert.rejects(linkPayment(link.id, { source: payer }), { code: 'LINK_INACTIVE', status: 410 });
  assert.equal(updateLink(keyA, link.id, { active: true }).active, true);
});

test('lists keep to the workspace and mode, and count what each link was paid', async () => {
  const link = await createLink(keyA, { ...base, amount: '10' });
  const a = await linkPayment(link.id, { source: payer });
  const b = await linkPayment(link.id, { source: payer2 });
  run("UPDATE payments SET status = 'succeeded', delivered = '10.0000000' WHERE id = ?", a.hash);
  run("UPDATE payments SET status = 'succeeded', delivered = '10.2500000' WHERE id = ?", b.hash);
  const listed = listLinks(keyA, { limit: 100 }).data.find((l) => l.id === link.id)!;
  assert.deepEqual(listed.paid, { count: 2, total: '20.2500000' });
  assert.equal(listLinks(keyB).data.length, 0);
  assert.equal(listLinks({ ...keyA, mode: 'live' }).data.length, 0);
  const page = listLinks(keyA, { limit: 2 });
  assert.equal(page.data.length, 2);
  assert.equal(page.hasMore, true);
  const next = listLinks(keyA, { limit: 100, before: page.data[1].id });
  assert.ok(next.data.every((l) => !page.data.some((p) => p.id === l.id)));
});
