// Cash-out through a SEP-24 anchor, against a stand-in anchor and Horizon: no network.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, Memo, Networks, Operation, TransactionBuilder, WebAuth, type Transaction } from '@stellar/stellar-sdk';
import { closeDatabase, get, openDatabase, run, useDatabase } from '../src/db.ts';
import { network } from '../src/config.ts';
import {
  assetLabel,
  buildCashoutTransaction,
  cashoutChallenge,
  cashoutStatus,
  cashoutTransaction,
  checkCashouts,
  clearAnchorCache,
  createCashout,
  getCashout,
  listAnchors,
  listCashouts,
  parseStellarToml,
  sizeConversion,
  tokenExpiry,
} from '../src/cashout.ts';

const net = network('testnet');
const USDC = net.stablecoins.USDC;
const HOST = 'testanchor.stellar.org';
const anchorKey = Keypair.random();
const payoutAccount = Keypair.random().publicKey();
const user = Keypair.random();

/** A stand-in for testanchor.stellar.org and Horizon. Tests change `anchor` to steer it. */
const anchor = {
  toml: '',
  status: 'incomplete',
  extra: {} as Record<string, unknown>,
  sessions: 0,
  lastWithdraw: null as Record<string, unknown> | null,
  balance: '50.0000000',
  calls: [] as string[],
};

function standardToml(issuer = USDC.issuer) {
  return `
NETWORK_PASSPHRASE="${Networks.TESTNET}"
SIGNING_KEY="${anchorKey.publicKey()}"
WEB_AUTH_ENDPOINT="https://${HOST}/auth"
TRANSFER_SERVER_SEP0024="https://${HOST}/sep24/"

[[CURRENCIES]]
code="USDC"
issuer="${issuer}"
status = "test"

[DOCUMENTATION]
ORG_NAME="Stand-in anchor" # a comment
`;
}

const jwt = (exp: number) => `h.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.s`;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const realFetch = globalThis.fetch;
before(() => {
  useDatabase(openDatabase(':memory:'));
  run("INSERT INTO workspaces (id, name, created_at) VALUES ('ws_a', 'A', 0), ('ws_b', 'B', 0)");
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    anchor.calls.push(`${method} ${url.host}${url.pathname}`);
    if (url.host === HOST) {
      if (url.pathname === '/.well-known/stellar.toml') return new Response(anchor.toml);
      if (url.pathname === '/auth' && method === 'GET') {
        const account = url.searchParams.get('account')!;
        return json({ transaction: WebAuth.buildChallengeTx(anchorKey, account, HOST, 300, Networks.TESTNET, HOST), network_passphrase: Networks.TESTNET });
      }
      if (url.pathname === '/auth' && method === 'POST') {
        const { transaction } = JSON.parse(String(init?.body));
        const tx = TransactionBuilder.fromXDR(transaction, Networks.TESTNET) as Transaction;
        if (tx.signatures.length < 2) return json({ error: 'the challenge must be signed by the account' }, 400);
        anchor.sessions += 1;
        return json({ token: jwt(Math.floor(Date.now() / 1000) + 3600) });
      }
      if (url.pathname === '/sep24/transactions/withdraw/interactive') {
        anchor.lastWithdraw = JSON.parse(String(init?.body));
        return json({ type: 'interactive_customer_info_needed', url: `https://${HOST}/sep24/form?token=one-time`, id: 'anchor-tx-1' });
      }
      if (url.pathname === '/sep24/transaction') {
        assert.match(String((init?.headers as Record<string, string>).authorization), /^Bearer h\./);
        return json({ transaction: { id: url.searchParams.get('id'), status: anchor.status, ...anchor.extra } });
      }
      if (url.pathname === '/sep24/info') {
        return json({ withdraw: { USDC: { enabled: true, min_amount: 1, max_amount: 10 } } });
      }
    }
    if (url.host === 'horizon-testnet.stellar.org' && url.pathname.startsWith('/accounts/')) {
      return json({
        sequence: '1000',
        balances: [
          { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC.issuer, balance: anchor.balance },
          { asset_type: 'native', balance: '100.0000000' },
        ],
      });
    }
    return new Response('not stubbed', { status: 599 });
  }) as typeof fetch;
});
after(() => {
  globalThis.fetch = realFetch;
  closeDatabase();
});
beforeEach(() => {
  clearAnchorCache();
  Object.assign(anchor, { toml: standardToml(), status: 'incomplete', extra: {}, lastWithdraw: null, balance: '50.0000000', calls: [] });
});

const keyA = { id: 'key_a', workspaceId: 'ws_a', mode: 'test' as const, kind: 'secret' as const };
const keyB = { id: 'key_b', workspaceId: 'ws_b', mode: 'test' as const, kind: 'secret' as const };

async function start(amount: string | undefined = '5', key: typeof keyA | null = keyA) {
  const c = await cashoutChallenge({ network: 'testnet', anchor: 'testanchor', account: user.publicKey() });
  const tx = TransactionBuilder.fromXDR(c.challenge, Networks.TESTNET) as Transaction;
  tx.sign(user);
  return createCashout({ network: 'testnet', anchor: 'testanchor', account: user.publicKey(), asset: 'USDC', amount, signedChallenge: tx.toXDR() }, key);
}

function readyForPayment(extra: Record<string, unknown> = {}) {
  anchor.status = 'pending_user_transfer_start';
  anchor.extra = { amount_in: '5', amount_out: '4.5', fee_details: { total: '0.5' }, amount_out_asset: 'iso4217:USD', withdraw_anchor_account: payoutAccount, withdraw_memo: '42', withdraw_memo_type: 'id', ...extra };
}

// --- Pure pieces ----------------------------------------------------------------------------------

test('stellar.toml parsing reads values, tables, arrays of tables and comments', () => {
  const toml = parseStellarToml(standardToml());
  assert.equal(toml.values.SIGNING_KEY, anchorKey.publicKey());
  assert.equal(toml.values.TRANSFER_SERVER_SEP0024, `https://${HOST}/sep24/`);
  assert.equal(toml.values.ORG_NAME, undefined, 'keys inside other tables are not top-level values');
  assert.deepEqual(
    toml.currencies.map((c) => [c.code, c.issuer]),
    [['USDC', USDC.issuer]],
  );
});

test('anchor statuses map onto the few a product needs', () => {
  assert.equal(cashoutStatus('incomplete'), 'needs_info');
  assert.equal(cashoutStatus('pending_user_transfer_start'), 'awaiting_payment');
  assert.equal(cashoutStatus('pending_anchor'), 'processing');
  assert.equal(cashoutStatus('completed'), 'completed');
  assert.equal(cashoutStatus('too_small'), 'failed');
  assert.equal(cashoutStatus('something_new'), 'processing');
  assert.equal(assetLabel('iso4217:ARS'), 'ARS');
  assert.equal(assetLabel(`stellar:USDC:${USDC.issuer}`), 'USDC');
  assert.equal(assetLabel(null), null);
});

test('a token expiry comes from its exp claim, or an hour for opaque tokens', () => {
  assert.equal(tokenExpiry(jwt(2_000_000_000)), 2_000_000_000_000);
  assert.equal(tokenExpiry('opaque', 1000), 1000 + 3_600_000);
});

test('a conversion is sized so the guard floor alone covers the payout', () => {
  // 10 in gives a floor of 9.5 out; 5 out needs 10 * 5 / 9.5 = 5.2631579 (rounded up), plus 0.1% and a stroop.
  const send = sizeConversion(50_000_000n, 100_000_000n, 95_000_000n);
  const exact = 52_631_579n;
  assert.equal(send, exact + exact / 1000n + 1n);
  assert.ok((send * 95_000_000n) / 100_000_000n >= 50_000_000n);
  assert.throws(() => sizeConversion(1n, 1n, 0n), /reference price/);
});

test('the anchor payment carries its memo, and a conversion comes first with its floor', () => {
  const EURC = net.stablecoins.EURC;
  const plain = buildCashoutTransaction(net, { source: user.publicKey(), sequence: '7', coin: USDC, destination: payoutAccount, amount: 50_000_000n, memo: Memo.id('42') });
  assert.equal(plain.operations.length, 1);
  assert.equal(plain.memo.type, 'id');
  assert.equal(String(plain.memo.value), '42');
  const pay = plain.operations[0] as Operation.Payment;
  assert.equal(pay.destination, payoutAccount);
  assert.equal(pay.amount, '5.0000000');

  const converted = buildCashoutTransaction(net, {
    source: user.publicKey(),
    sequence: '7',
    coin: USDC,
    destination: payoutAccount,
    amount: 50_000_000n,
    memo: Memo.text('w-1'),
    conversion: { from: EURC, sendAmount: 48_000_000n, destMin: 50_100_000n, path: [{ code: 'XLM', issuer: null }] },
  });
  const [swap, payment] = converted.operations as [Operation.PathPaymentStrictSend, Operation.Payment];
  assert.equal(swap.type, 'pathPaymentStrictSend');
  assert.equal(swap.destination, user.publicKey(), 'the conversion pays the sender, who then pays the anchor');
  assert.equal(swap.destMin, '5.0100000');
  assert.equal(swap.sendAsset.code, 'EURC');
  assert.equal(swap.path[0].isNative(), true);
  assert.equal(payment.type, 'payment');
  assert.equal(converted.memo.type, 'text');
});

// --- Against the stand-in anchor -------------------------------------------------------------------

test('the challenge must come from the anchor key named in its stellar.toml', async () => {
  const c = await cashoutChallenge({ network: 'testnet', anchor: 'testanchor', account: user.publicKey() });
  assert.equal(c.account, user.publicKey());
  assert.equal(c.networkPassphrase, Networks.TESTNET);
  assert.ok(Date.parse(c.expiresAt) > Date.now());

  // An anchor whose stellar.toml names another signing key: its challenge is refused.
  clearAnchorCache();
  anchor.toml = standardToml().replace(anchorKey.publicKey(), Keypair.random().publicKey());
  await assert.rejects(cashoutChallenge({ network: 'testnet', anchor: 'testanchor', account: user.publicKey() }), { code: 'INVALID_CHALLENGE' });
});

test('bad input is refused before any anchor is asked', async () => {
  await assert.rejects(cashoutChallenge({ network: 'testnet', anchor: 'anclap', account: user.publicKey() }), { code: 'UNKNOWN_ANCHOR' });
  await assert.rejects(cashoutChallenge({ network: 'moon', anchor: 'testanchor', account: user.publicKey() }), { code: 'INVALID_NETWORK' });
  await assert.rejects(cashoutChallenge({ network: 'testnet', anchor: 'testanchor', account: 'CABC' }), { code: 'INVALID_ACCOUNT' });
  await assert.rejects(createCashout({ network: 'testnet', anchor: 'testanchor', account: user.publicKey(), asset: 'USDC' }, null), { code: 'INVALID_CHALLENGE' });
  assert.deepEqual(anchor.calls, []);
});

test('an unsigned challenge, another account, or a coin from another issuer is refused', async () => {
  const c = await cashoutChallenge({ network: 'testnet', anchor: 'testanchor', account: user.publicKey() });
  const base = { network: 'testnet', anchor: 'testanchor', asset: 'USDC' };
  await assert.rejects(createCashout({ ...base, account: user.publicKey(), signedChallenge: c.challenge }, null), { code: 'ANCHOR_REFUSED' });
  await assert.rejects(createCashout({ ...base, account: Keypair.random().publicKey(), signedChallenge: c.challenge }, null), { code: 'INVALID_CHALLENGE' });
  await assert.rejects(createCashout({ ...base, asset: 'EURC', account: user.publicKey(), signedChallenge: c.challenge }, null), { code: 'UNSUPPORTED_ASSET' });

  clearAnchorCache();
  anchor.toml = standardToml(Keypair.random().publicKey());
  await assert.rejects(start(), { code: 'ANCHOR_ASSET_MISMATCH' });
});

test('a cash-out starts a withdrawal, hides its url, and seals the anchor session', async () => {
  const c = await start('5');
  assert.equal(c.status, 'needs_info');
  assert.equal(c.url, `https://${HOST}/sep24/form?token=one-time`);
  assert.equal(c.tracking, 'active');
  assert.deepEqual(anchor.lastWithdraw, { asset_code: 'USDC', asset_issuer: USDC.issuer, account: user.publicKey(), lang: 'en', amount: '5.0000000' });

  const row = get<{ token: string; detail: string | null }>('SELECT token, detail FROM cashouts WHERE id = ?', c.id)!;
  assert.match(row.token, /^v1\./, 'the session token is stored sealed');
  assert.ok(!JSON.stringify(row).includes('one-time'), 'the url is never stored');

  const again = await getCashout(c.id, keyA, Date.now() + 10_000);
  assert.equal('url' in again, false);
});

test('a cash-out is followed to completion, with a webhook event at each step that matters', async () => {
  const c = await start('5');
  const t0 = Date.now();

  readyForPayment();
  const ready = await getCashout(c.id, keyA, t0 + 10_000);
  assert.equal(ready.status, 'awaiting_payment');
  assert.equal(ready.amountFee, '0.5', 'fee_details.total stands in for amount_fee');
  assert.equal(ready.amountOutCurrency, 'USD');
  assert.deepEqual(ready.payment, { destination: payoutAccount, amount: '5', memo: '42', memoType: 'id' });

  const built = await cashoutTransaction(c.id, {}, keyA, t0 + 11_000);
  const tx = TransactionBuilder.fromXDR(built.xdr, Networks.TESTNET) as Transaction;
  assert.equal(tx.source, user.publicKey());
  assert.equal(tx.memo.type, 'id');
  assert.equal(String(tx.memo.value), '42');
  assert.equal((tx.operations[0] as Operation.Payment).destination, payoutAccount);
  assert.equal((tx.operations[0] as Operation.Payment).amount, '5.0000000');
  assert.equal(built.conversion, null);
  const unsent = await getCashout(c.id, keyA, t0 + 12_000);
  assert.equal(unsent.stellarTransaction, null, 'a built payment is not shown as sent');

  anchor.status = 'completed';
  anchor.extra = { ...anchor.extra, stellar_transaction_id: built.hash, message: 'paid' };
  await checkCashouts(t0 + 40_000);
  const done = await getCashout(c.id, keyA, t0 + 50_000);
  assert.equal(done.status, 'completed');
  assert.equal(done.tracking, 'done');
  assert.equal(done.stellarTransaction, built.hash);
  assert.equal(get<{ token: string | null }>('SELECT token FROM cashouts WHERE id = ?', c.id)!.token, null, 'the anchor session is dropped once done');

  const events = get<{ types: string }>("SELECT group_concat(type, ',') AS types FROM (SELECT type FROM events WHERE workspace_id = 'ws_a' AND data LIKE ? ORDER BY created_at)", `%${c.id}%`)!;
  assert.equal(events.types, 'cashout.awaiting_payment,cashout.completed');
});

test('the payment is refused until the anchor is ready, and without the coins', async () => {
  const c = await start(undefined);
  await assert.rejects(cashoutTransaction(c.id, {}, keyA, Date.now() + 10_000), { code: 'CASHOUT_NOT_READY' });
  readyForPayment();
  anchor.balance = '1.0000000';
  await assert.rejects(cashoutTransaction(c.id, {}, keyA, Date.now() + 20_000), { code: 'INSUFFICIENT_BALANCE' });
});

test('another workspace cannot see or pay a cash-out; lists keep to their workspace', async () => {
  const c = await start('5');
  await assert.rejects(getCashout(c.id, keyB), { code: 'CASHOUT_NOT_FOUND' });
  await assert.rejects(cashoutTransaction(c.id, {}, keyB), { code: 'CASHOUT_NOT_FOUND' });
  await assert.rejects(getCashout('co_missing', keyA), { code: 'CASHOUT_NOT_FOUND' });
  assert.ok(listCashouts('ws_a', 'test').data.some((x) => x.id === c.id));
  assert.equal(listCashouts('ws_b', 'test').data.length, 0);
  assert.equal(listCashouts('ws_a', 'live').data.length, 0);
});

test('a refund at the anchor ends tracking and tells the workspace', async () => {
  const c = await start('5');
  anchor.status = 'refunded';
  const refunded = await getCashout(c.id, keyA, Date.now() + 10_000);
  assert.equal(refunded.status, 'refunded');
  const last = get<{ type: string }>("SELECT type FROM events WHERE workspace_id = 'ws_a' AND data LIKE ? ORDER BY created_at DESC LIMIT 1", `%${c.id}%`)!;
  assert.equal(last.type, 'cashout.failed');
});

test('the directory shows live terms, and an unreachable anchor as unavailable', async () => {
  const live = await listAnchors({ network: 'testnet' });
  assert.equal(live.anchors[0].available, true);
  assert.deepEqual(live.anchors[0].assets[0], { code: 'USDC', issuer: USDC.issuer, enabled: true, minAmount: '1', maxAmount: '10' });

  clearAnchorCache();
  anchor.toml = 'SIGNING_KEY="not-a-key"';
  const down = await listAnchors({ network: 'testnet' });
  assert.equal(down.anchors[0].available, false);
  assert.match(String(down.anchors[0].error), /SIGNING_KEY/);
});
