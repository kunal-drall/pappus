// MCP tools for payment links and cash-outs, through the real server: the key on the
// MCP connection, the workspace tools it unlocks, and the request log those calls land in.
// Horizon is stood in for; the anchors are unreachable, which list_cashout_anchors reports.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Keypair, Networks, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { all, openDatabase, run, useDatabase } from '../src/db.ts';
import { createKey } from '../src/apikeys.ts';
import { listLogs } from '../src/ledger.ts';
import { network } from '../src/config.ts';
import { startServer } from '../src/server.ts';
import { MODERN_VERSION } from '../src/mcp.ts';

// Response shapes are checked field by field below.
type Loose = any;

const USDC = network('testnet').stablecoins.USDC;
const merchant = Keypair.random().publicKey();
const payer = Keypair.random().publicKey();
const anchorAccount = Keypair.random().publicKey();
const usdcLine = (balance: string) => ({ asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC.issuer, balance });
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let base = '';
let server: Server;
let shopKey = '';
let otherKey = '';
let publishableKey = '';
const realFetch = globalThis.fetch;

before(async () => {
  useDatabase(openDatabase(':memory:'));
  run("INSERT INTO workspaces (id, name, created_at) VALUES ('ws_shop', 'Corner Bakery', 0), ('ws_other', 'Other', 0)");
  shopKey = createKey('ws_shop', { mode: 'test' }, null).secret;
  otherKey = createKey('ws_other', { mode: 'test' }, null).secret;
  publishableKey = createKey('ws_shop', { mode: 'test', kind: 'publishable' }, null).secret;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === '127.0.0.1') return realFetch(input, init);
    if (url.host === 'horizon-testnet.stellar.org' && url.pathname.startsWith('/accounts/')) {
      const id = url.pathname.split('/')[2];
      if (id === merchant) return reply({ sequence: '10', balances: [usdcLine('0.0000000')] });
      if (id === payer) return reply({ sequence: '20', balances: [usdcLine('80.0000000')] });
      return reply({ status: 404 }, 404);
    }
    return new Response('not stubbed', { status: 599 });
  }) as typeof fetch;
  server = await startServer(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.close();
  globalThis.fetch = realFetch;
});

const META = {
  'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '0' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

/** One tools/call over HTTP, as a 2026-07-28 client sends it. */
async function call(name: string, args: Record<string, unknown>, key?: string) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'mcp-protocol-version': MODERN_VERSION,
      'mcp-method': 'tools/call',
      'mcp-name': name,
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: META } }),
  });
  const body = (await res.json()) as Loose;
  return { status: res.status, headers: res.headers, body, result: body.result };
}

function errorOf(result: Loose): { code: string; text: string } {
  assert.equal(result.isError, true, result.content?.[0]?.text);
  const text = result.content[0].text as string;
  return { code: JSON.parse(text.slice(text.indexOf('\n\n{') + 2)).error.code, text };
}

const link = { label: 'Sourdough box', amount: '12.5', currency: 'USDC', destination: merchant };
let linkId = '';

test('workspace tools need a secret key on the connection, and say how to add one', async () => {
  const none = await call('create_payment_link', link);
  assert.equal(none.status, 200);
  const e = errorOf(none.result);
  assert.equal(e.code, 'UNAUTHENTICATED');
  assert.match(e.text, /Authorization: Bearer sk_test_/);
  assert.equal(errorOf((await call('list_payment_links', {})).result).code, 'UNAUTHENTICATED');
  assert.equal(errorOf((await call('list_payment_links', {}, publishableKey)).result).code, 'PUBLISHABLE_KEY_NOT_ALLOWED');

  // A bad key is refused before any tool runs.
  const bad = await call('get_quote', { from: 'USDC', to: 'EURC', amount: '1' }, 'sk_test_nope');
  assert.equal(bad.status, 401);
  assert.match(bad.headers.get('www-authenticate') ?? '', /^Bearer /);
  assert.equal(bad.body.error.data.code, 'INVALID_API_KEY');
});

test('create_payment_link makes a checkout link for the key\'s workspace', async () => {
  const r = await call('create_payment_link', { ...link, description: 'Two loaves a week' }, shopKey);
  assert.equal(r.result.isError, false, r.result.content[0].text);
  const data = r.result.structuredContent;
  assert.match(data.id, /^pl_[A-Za-z0-9]{16}$/);
  assert.equal(data.network, 'testnet');
  assert.equal(data.amount, '12.5000000');
  assert.equal(data.destination, merchant);
  assert.equal(data.active, true);
  assert.match(data.url, new RegExp(`/pay/${data.id}$`));
  const summary = r.result.content[0].text as string;
  assert.match(summary, /^Payment link created: "Sourdough box" for 12\.5 USDC \(worthless test coins on testnet\)/);
  assert.ok(summary.includes(data.url));
  linkId = data.id;

  const typo = await call('create_payment_link', { ...link, amount: 12.5 }, shopKey);
  assert.equal(errorOf(typo.result).code, 'INVALID_ARGUMENTS');
  const live = await call('create_payment_link', { ...link, destination: Keypair.random().publicKey() }, shopKey);
  assert.equal(errorOf(live.result).code, 'DESTINATION_NOT_FOUND');
});

test('anyone can read a link and build its payment; only the owner sees the destination', async () => {
  const pub = await call('get_payment_link', { id: linkId });
  assert.equal(pub.result.isError, false);
  assert.equal(pub.result.structuredContent.merchant, 'Corner Bakery');
  assert.equal(pub.result.structuredContent.destination, undefined);
  assert.equal(pub.result.structuredContent.paid, undefined);
  assert.match(pub.result.content[0].text, /^"Sourdough box" from Corner Bakery: 12\.5 USDC on testnet \(test coins, no real money\)\. It takes payments\./);

  const own = await call('get_payment_link', { id: linkId }, shopKey);
  assert.equal(own.result.structuredContent.destination, merchant);
  assert.deepEqual(own.result.structuredContent.paid, { count: 0, total: '0.0000000' });
  const other = await call('get_payment_link', { id: linkId }, otherKey);
  assert.equal(other.result.structuredContent.destination, undefined);

  const pay = await call('pay_payment_link', { id: linkId, source: payer });
  assert.equal(pay.result.isError, false, pay.result.content[0].text);
  const built = pay.result.structuredContent;
  assert.deepEqual(built.pays, { coin: 'USDC', amount: '12.5000000' });
  assert.equal(built.receives.atLeast, '12.5000000');
  assert.ok(built.sep7Uri.startsWith('web+stellar:tx?xdr='));
  assert.match(built.next, /get_transaction/);
  const tx = TransactionBuilder.fromXDR(built.xdr, Networks.TESTNET) as Transaction;
  assert.equal(tx.source, payer);
  assert.equal(tx.signatures.length, 0);
  const op = tx.operations[0] as Loose;
  assert.equal(op.destination, merchant);
  assert.equal(op.destMin, '12.5000000');
  assert.match(pay.result.content[0].text, /Corner Bakery receives at least 12\.5 USDC, the price/);
});

test('list_payment_links shows the workspace\'s own links with what they took', async () => {
  const mine = await call('list_payment_links', {}, shopKey);
  assert.equal(mine.result.isError, false);
  assert.deepEqual(mine.result.structuredContent.data.map((l: Loose) => l.id), [linkId]);
  assert.match(mine.result.content[0].text, /^1 testnet payment link:\n- "Sourdough box" \(pl_\w+\): 12\.5 USDC, active, 0 payments totalling 0 USDC\./);
  const theirs = await call('list_payment_links', {}, otherKey);
  assert.deepEqual(theirs.result.structuredContent.data, []);
  assert.match(theirs.result.content[0].text, /no testnet payment links yet/);
});

test('update_payment_link switches a link off, and a switched-off link cannot be paid', async () => {
  assert.equal(errorOf((await call('update_payment_link', { id: linkId, active: 'false' }, shopKey)).result).code, 'INVALID_ARGUMENTS');
  assert.equal(errorOf((await call('update_payment_link', { id: linkId }, shopKey)).result).code, 'INVALID_ARGUMENTS');
  assert.equal(errorOf((await call('update_payment_link', { id: linkId, active: false }, otherKey)).result).code, 'LINK_NOT_FOUND');

  const off = await call('update_payment_link', { id: linkId, active: false }, shopKey);
  assert.equal(off.result.structuredContent.active, false);
  assert.match(off.result.content[0].text, /switched off/);
  const refused = errorOf((await call('pay_payment_link', { id: linkId, source: payer })).result);
  assert.equal(refused.code, 'LINK_INACTIVE');
  assert.match(refused.text, /Ask them for a new link/);

  const on = await call('update_payment_link', { id: linkId, active: true, label: 'Sourdough box, weekly' }, shopKey);
  assert.equal(on.result.structuredContent.active, true);
  assert.equal(on.result.structuredContent.label, 'Sourdough box, weekly');
});

test('cash-out tools: anchors, where a cash-out stands, and the payment that funds it', async () => {
  const anchors = await call('list_cashout_anchors', { network: 'testnet' });
  assert.equal(anchors.result.isError, false);
  assert.equal(anchors.result.structuredContent.anchors[0].id, 'testanchor');
  assert.equal(anchors.result.structuredContent.anchors[0].available, false);
  assert.match(anchors.result.content[0].text, /Stellar test anchor \(testanchor\.stellar\.org\): .*not reachable just now/);

  assert.equal(errorOf((await call('get_cashout', { id: 'co_missing' })).result).code, 'CASHOUT_NOT_FOUND');

  const detail = { status: 'pending_user_transfer_start', amount_in: '20', withdraw_anchor_account: anchorAccount, withdraw_memo: '8812', withdraw_memo_type: 'id' };
  run(
    `INSERT INTO cashouts (id, workspace_id, mode, network, anchor, account, asset, amount, anchor_tx_id, status, anchor_status, detail, created_at, updated_at)
     VALUES ('co_ready', 'ws_shop', 'test', 'testnet', 'testanchor', ?, 'USDC', '20', 'tx1', 'awaiting_payment', 'pending_user_transfer_start', ?, 0, 0)`,
    payer,
    JSON.stringify(detail),
  );
  const ready = await call('get_cashout', { id: 'co_ready' });
  assert.equal(ready.result.structuredContent.status, 'awaiting_payment');
  assert.match(ready.result.content[0].text, /waits for 20 USDC\. Call build_cashout_payment/);
  assert.equal(errorOf((await call('get_cashout', { id: 'co_ready' }, otherKey)).result).code, 'CASHOUT_NOT_FOUND');

  const pay = await call('build_cashout_payment', { id: 'co_ready' }, shopKey);
  assert.equal(pay.result.isError, false, pay.result.content[0].text);
  const tx = TransactionBuilder.fromXDR(pay.result.structuredContent.xdr, Networks.TESTNET) as Transaction;
  assert.equal(tx.source, payer);
  assert.equal(tx.memo.type, 'id');
  assert.equal(String(tx.memo.value), '8812');
  assert.equal((tx.operations.at(-1) as Loose).destination, anchorAccount);
  assert.match(pay.result.content[0].text, /20 USDC to the anchor .* with memo 8812/);

  run(
    `INSERT INTO cashouts (id, workspace_id, mode, network, anchor, account, asset, amount, anchor_tx_id, status, anchor_status, detail, created_at, updated_at)
     VALUES ('co_done', NULL, NULL, 'testnet', 'testanchor', ?, 'USDC', '20', 'tx2', 'completed', 'completed', ?, 0, 0)`,
    payer,
    JSON.stringify({ status: 'completed', amount_in: '20', amount_out: '19', amount_out_asset: 'iso4217:USD', amount_fee: '1' }),
  );
  const done = await call('get_cashout', { id: 'co_done' });
  assert.match(done.result.content[0].text, /completed\. 19 USD was sent to the bank account after a fee of 1\./);
  assert.equal(errorOf((await call('build_cashout_payment', { id: 'co_done' })).result).code, 'CASHOUT_NOT_READY');
});

test('tool calls made with a key land in the workspace\'s request log', () => {
  const rows = all<{ method: string; route: string; status: number; error_code: string | null; workspace_id: string; request_body: string }>(
    "SELECT method, route, status, error_code, workspace_id, request_body FROM request_log WHERE method = 'MCP' ORDER BY at",
  );
  const shop = rows.filter((r) => r.workspace_id === 'ws_shop');
  assert.ok(shop.some((r) => r.route === 'create_payment_link' && r.status === 200));
  assert.ok(shop.some((r) => r.route === 'create_payment_link' && r.status === 422 && r.error_code === 'DESTINATION_NOT_FOUND'));
  assert.ok(shop.some((r) => r.route === 'update_payment_link' && r.status === 200));
  assert.ok(shop.some((r) => r.route === 'list_payment_links' && r.status === 403 && r.error_code === 'PUBLISHABLE_KEY_NOT_ALLOWED'));
  assert.deepEqual(JSON.parse(shop.find((r) => r.route === 'create_payment_link')!.request_body).label, 'Sourdough box');
  // Only calls made with a key are logged: get_payment_link ran once without one and twice with one.
  assert.equal(rows.filter((r) => r.route === 'get_payment_link').length, 2);
  // The console's log search finds them by tool name.
  const found = listLogs('ws_shop', 'test', { q: 'payment_link' }).data;
  assert.ok(found.length >= 4 && found.every((l) => l.method === 'MCP' && /payment_link/.test(l.route)));
});
