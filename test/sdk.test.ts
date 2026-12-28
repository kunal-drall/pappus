// The JavaScript SDK (sdk/), with no network: against the real server for validation
// errors and idempotency, and against a fake fetch for retries and pay().

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Account, Keypair, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { startServer } from '../src/server.ts';
import {
  Pappus,
  PappusError,
  VERSION,
  WEBHOOK_EVENT_TYPES,
  fromUnits,
  toUnits,
  verifyWebhook,
  type FetchLike,
  type PappusOptions,
  type RefusalDetails,
  type SignTransactionOptions,
} from '../sdk/index.js';
import { keypairSigner } from '../sdk/node.js';
import { createHmac } from 'node:crypto';
import { EVENT_TYPES, signatureHeader } from '../src/webhooks.ts';

let base = '';
let close: () => void = () => {};

before(async () => {
  const server = await startServer(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});
after(() => close());

interface Sent {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Resolves with the PappusError a call rejects with. */
async function rejection(promise: Promise<unknown>): Promise<PappusError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof PappusError, `expected a PappusError, got ${String(error)}`);
    return error;
  }
  assert.fail('expected the call to fail');
}

/** The real fetch, recording what the SDK sends. */
function recording() {
  const sent: Sent[] = [];
  const fetch: FetchLike = (url, init) => {
    sent.push({ method: init.method, url, headers: init.headers, body: init.body });
    return globalThis.fetch(url, init);
  };
  return { sent, fetch };
}

// --- Against the real server -------------------------------------------------------

test('API errors become PappusError with code, status, requestId and docs', async () => {
  const { sent, fetch } = recording();
  const pappus = new Pappus({ baseUrl: base, fetch });

  const error = await rejection(pappus.quotes.create({ from: 'USDC', to: 'USDC', amount: '1' }));
  assert.equal(error.name, 'PappusError');
  assert.equal(error.code, 'SAME_ASSET');
  assert.equal(error.status, 400);
  assert.match(error.requestId ?? '', /^req_[\w-]{12}$/);
  assert.equal(error.docs, 'https://pappus.dev/docs#ref-errors');
  assert.equal(error.message, 'from and to must differ');
  assert.equal(sent.length, 1, 'a 4xx is not retried');
  assert.match(sent[0].headers['idempotency-key'], UUID);
  assert.equal(sent[0].headers['x-pappus-client'], `pappus-sdk-js/${VERSION}`);
  assert.equal(JSON.parse(sent[0].body ?? '{}').network, 'testnet', 'the client network is the default');

  const cases: Array<[() => Promise<unknown>, number, string]> = [
    [() => pappus.payments.create({ quoteId: 'q1.e30.AAAA', source: 'GB3YACMMNOG3BSSJAMHBKRHVNBOJG3NF443RZPSIODWEIKUDOAZJUV72' }), 400, 'INVALID_QUOTE'],
    [() => pappus.payments.create({ from: 'USDC', to: 'EURC', amount: '1', source: 'nope' }), 400, 'INVALID_ACCOUNT'],
    [() => pappus.transactions.submit({ xdr: 'AAAA' }), 400, 'INVALID_XDR'],
    [() => pappus.transactions.retrieve('xyz'), 400, 'INVALID_HASH'],
    [() => pappus.deposits.cctp.prepare({ sourceChain: 'solana', amount: '1', recipient: 'x' }), 400, 'UNSUPPORTED_CHAIN'],
    [() => pappus.request('GET', '/v1/nope'), 404, 'NOT_FOUND'],
  ];
  for (const [call, status, code] of cases) {
    const e = await rejection(call());
    assert.equal(e.code, code);
    assert.equal(e.status, status, code);
    assert.match(e.requestId ?? '', /^req_/, code);
  }
  assert.equal(sent.length, 1 + cases.length, 'none of them retried');
});

test('every POST carries an Idempotency-Key, and the same key replays the first answer', async () => {
  const { sent, fetch } = recording();
  const pappus = new Pappus({ baseUrl: base, fetch });
  const key = `sdk-test-${Date.now()}`;

  const first = await rejection(pappus.quotes.create({ from: 'USDC', to: 'USDC', amount: '1' }, { idempotencyKey: key }));
  const again = await rejection(pappus.quotes.create({ from: 'USDC', to: 'USDC', amount: '1' }, { idempotencyKey: key }));
  assert.equal(again.requestId, first.requestId, 'the replay names the first request');
  assert.deepEqual(sent.map((s) => s.headers['idempotency-key']), [key, key]);

  const reused = await rejection(pappus.quotes.create({ from: 'USDC', to: 'EURC', amount: '2' }, { idempotencyKey: key }));
  assert.equal(reused.code, 'IDEMPOTENCY_KEY_REUSED');
  assert.equal(reused.status, 422);

  // GETs carry no key; results expose response metadata without it showing up in the data.
  const pairs = await pappus.pairs.list();
  assert.equal(pairs.network, 'testnet');
  assert.equal(sent.at(-1)?.headers['idempotency-key'], undefined);
  assert.match(pairs.lastResponse.requestId ?? '', /^req_/);
  assert.equal(pairs.lastResponse.idempotencyKey, null);
  assert.equal(pairs.lastResponse.replayed, false);
  assert.ok(!Object.keys(pairs).includes('lastResponse'));
  assert.equal((await pappus.pairs.list({ network: 'mainnet' })).network, 'mainnet', 'a per-call network overrides');
});

test('a rate limit longer than 30 s is handed back at once, not waited out', async () => {
  const { sent, fetch } = recording();
  const sleeps: number[] = [];
  const pappus = new Pappus({ baseUrl: base, fetch, _sleep: async (ms) => void sleeps.push(ms) });
  // The faucet allows 5 per client per hour; without a valid account each call fails fast.
  for (let i = 0; i < 5; i++) assert.equal((await rejection(pappus.faucet.request({ account: 'C' }))).code, 'INVALID_ACCOUNT');
  const limited = await rejection(pappus.faucet.request({ account: 'C' }));
  assert.equal(limited.code, 'RATE_LIMITED');
  assert.equal(limited.status, 429);
  assert.ok((limited.details as { retryAfterSec: number }).retryAfterSec > 30);
  assert.equal(sent.length, 6, 'not retried');
  assert.deepEqual(sleeps, []);
});

// --- Against a fake fetch ----------------------------------------------------------

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'x-request-id': `req_fake${status}`, ...headers },
  });

const envelope = (code: string, details: unknown = null) => ({
  error: { code, message: code.toLowerCase(), details, requestId: 'req_envelope', docs: 'https://pappus.dev/docs#ref-errors' },
});

function fake(respond: (call: Sent, index: number) => Response | Promise<Response>) {
  const calls: Sent[] = [];
  const sleeps: number[] = [];
  const fetch: FetchLike = async (url, init) => {
    const call = { method: init.method, url, headers: init.headers, body: init.body };
    calls.push(call);
    return respond(call, calls.length - 1);
  };
  const client = (options: PappusOptions = {}) =>
    new Pappus({ baseUrl: 'https://api.test/', fetch, _sleep: async (ms) => void sleeps.push(ms), ...options });
  return { calls, sleeps, client };
}

const pathOf = (call: Sent) => new URL(call.url).pathname;
const bodyOf = (call: Sent) => JSON.parse(call.body ?? '{}') as Record<string, unknown>;

test('retries a 503 with backoff, reusing the Idempotency-Key', async () => {
  const { calls, sleeps, client } = fake((_call, i) => (i < 2 ? json(503, envelope('INTERNAL')) : json(200, { ok: true })));
  const result = await client().quotes.create({ from: 'USDC', to: 'EURC', amount: '10' });
  assert.deepEqual({ ...result }, { ok: true });
  assert.equal(calls.length, 3);
  assert.equal(new Set(calls.map((c) => c.headers['idempotency-key'])).size, 1, 'one key across retries');
  assert.equal(new Set(calls.map((c) => c.body)).size, 1, 'the same body across retries');
  assert.equal(result.lastResponse.idempotencyKey, calls[0].headers['idempotency-key']);
  assert.equal(sleeps.length, 2);
  assert.ok(sleeps[0] >= 250 && sleeps[0] <= 500, `first backoff ${sleeps[0]}`);
  assert.ok(sleeps[1] >= 500 && sleeps[1] <= 1000, `second backoff ${sleeps[1]}`);
});

test('honours retry-after on 429 and IDEMPOTENCY_IN_PROGRESS', async () => {
  const limited = fake((_call, i) => (i === 0 ? json(429, envelope('RATE_LIMITED', { retryAfterSec: 2 }), { 'retry-after': '2' }) : json(200, { ok: true })));
  await limited.client().quotes.create({ from: 'USDC', to: 'EURC', amount: '10' });
  assert.equal(limited.calls.length, 2);
  assert.deepEqual(limited.sleeps, [2000]);
  assert.equal(limited.calls[0].headers['idempotency-key'], limited.calls[1].headers['idempotency-key']);

  const running = fake((_call, i) =>
    i === 0 ? json(409, envelope('IDEMPOTENCY_IN_PROGRESS', { retryAfterSec: 1 }), { 'retry-after': '1' }) : json(200, { ok: true }, { 'idempotent-replayed': 'true' }),
  );
  const replayed = await running.client().payments.create({ quoteId: 'q1.x.y', source: 'G' }, { idempotencyKey: 'order-42' });
  assert.deepEqual(running.sleeps, [1000]);
  assert.deepEqual(running.calls.map((c) => c.headers['idempotency-key']), ['order-42', 'order-42']);
  assert.equal(replayed.lastResponse.replayed, true);
});

test('retries network errors and timeouts, then gives up with a PappusError', async () => {
  let failures = 0;
  const flaky = fake(() => {
    if (failures++ === 0) throw new TypeError('fetch failed');
    return json(200, { ok: true });
  });
  await flaky.client().pairs.list();
  assert.equal(flaky.calls.length, 2);

  const hang: FetchLike = (_url, init) =>
    new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
  let attempts = 0;
  const slow = new Pappus({ baseUrl: 'https://api.test', timeoutMs: 20, maxRetries: 1, _sleep: async () => {}, fetch: (url, init) => (attempts++, hang(url, init)) });
  const timedOut = await rejection(slow.pulse.get());
  assert.equal(timedOut.code, 'REQUEST_TIMEOUT');
  assert.equal(timedOut.status, 0);
  assert.equal(attempts, 2);

  const down = fake(() => json(503, envelope('RELAYER_UNAVAILABLE')));
  const exhausted = await rejection(down.client({ maxRetries: 2 }).faucet.request({ account: 'C' }));
  assert.equal(exhausted.code, 'RELAYER_UNAVAILABLE');
  assert.equal(exhausted.status, 503);
  assert.equal(exhausted.requestId, 'req_envelope');
  assert.equal(down.calls.length, 3);

  const proxy = fake(() => new Response('<html>Bad gateway</html>', { status: 502 }));
  const unexpected = await rejection(proxy.client({ maxRetries: 0 }).proof.get());
  assert.equal(unexpected.code, 'UNEXPECTED_RESPONSE');
  assert.equal(unexpected.status, 502);

  const invalid = fake(() => json(400, envelope('INVALID_AMOUNT')));
  await rejection(invalid.client().quotes.create({ from: 'USDC', to: 'EURC', amount: '1' }));
  assert.equal(invalid.calls.length, 1, 'a 400 is not retried');
});

// --- pay() -------------------------------------------------------------------------

const SOURCE = 'GB3YACMMNOG3BSSJAMHBKRHVNBOJG3NF443RZPSIODWEIKUDOAZJUV72';
const DESTINATION = 'GBLDJJBULYAMEC5KLECZFM7K6DDC7RRWXT4TRS5M2GIOSVBRNZCMHMUG';
const UNSIGNED_HASH = 'a'.repeat(64);
const SUBMITTED_HASH = 'b'.repeat(64);

const quoteOk = {
  network: 'testnet',
  from: { code: 'USDC', issuer: 'GUSDC' },
  to: { code: 'EURC', issuer: 'GEURC' },
  amountIn: '100.0000000',
  fee: { bps: 0, amount: '0.0000000', asset: 'USDC' },
  netIn: '100.0000000',
  toleranceBps: 50,
  verdict: 'ok',
  reason: null,
  minOut: '92.9000000',
  best: { venue: 'stellar-dex (direct)', amountOut: '93.3000000', rate: '0.93300000000000', deviationBps: -7, safe: true, path: [] },
  routes: [],
  maxSafe: null,
  id: 'q1.payload.mac',
  quotedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
};

const paymentJson = {
  network: 'testnet',
  networkPassphrase: 'Test SDF Network ; September 2015',
  xdr: 'UNSIGNED-XDR',
  hash: UNSIGNED_HASH,
  destMin: '92.9000000',
  expectedOut: '93.3000000',
  expiresAt: new Date(Date.now() + 120_000).toISOString(),
  quoteId: 'q1.payload.mac',
  quote: null,
  next: 'Sign the xdr with the source account, then POST it to /v1/transactions.',
};

const transactionJson = (hash: string) => ({
  network: 'testnet',
  hash,
  successful: true,
  ledger: 1234,
  createdAt: new Date().toISOString(),
  feeCharged: '100',
  memo: 'invoice 42',
  explorer: `https://stellar.expert/explorer/testnet/tx/${hash}`,
});

test('pay() runs quote -> payment from the quote id -> sign -> submit -> wait, in order', async () => {
  const log: string[] = [];
  const { calls, client } = fake((call) => {
    const path = pathOf(call);
    log.push(`${call.method} ${path}`);
    if (path === '/v1/quotes') return json(200, quoteOk);
    if (path === '/v1/payments') return json(200, paymentJson);
    if (path === '/v1/transactions') {
      return json(200, { network: 'testnet', hash: SUBMITTED_HASH, ledger: 1234, successful: true, explorer: 'x' });
    }
    if (path === `/v1/transactions/${SUBMITTED_HASH}`) return json(200, transactionJson(SUBMITTED_HASH));
    return json(404, envelope('NOT_FOUND'));
  });
  let signed: { xdr: string; options: SignTransactionOptions } | null = null;
  const signer = {
    async getAddress() {
      log.push('getAddress');
      return { address: SOURCE };
    },
    async signTransaction(xdr: string, options: SignTransactionOptions) {
      log.push('sign');
      signed = { xdr, options };
      return { signedTxXdr: 'SIGNED-XDR', signerAddress: SOURCE };
    },
  };

  const result = await client().pay({ from: 'USDC', to: 'EURC', amount: '100', destination: DESTINATION, memo: 'invoice 42', signer });

  assert.deepEqual(log, [
    'POST /v1/quotes',
    'getAddress',
    'POST /v1/payments',
    'sign',
    'POST /v1/transactions',
    `GET /v1/transactions/${SUBMITTED_HASH}`,
  ]);
  assert.deepEqual(bodyOf(calls[0]), { network: 'testnet', from: 'USDC', to: 'EURC', amount: '100' });
  assert.deepEqual(bodyOf(calls[1]), { quoteId: 'q1.payload.mac', source: SOURCE, destination: DESTINATION, memo: 'invoice 42' });
  assert.deepEqual(signed, { xdr: 'UNSIGNED-XDR', options: { networkPassphrase: 'Test SDF Network ; September 2015', address: SOURCE } });
  assert.deepEqual(bodyOf(calls[2]), { network: 'testnet', xdr: 'SIGNED-XDR' });
  assert.equal(new URL(calls[3].url).searchParams.get('network'), 'testnet');
  const keys = calls.filter((c) => c.method === 'POST').map((c) => c.headers['idempotency-key']);
  assert.equal(new Set(keys).size, 3, 'each POST has its own key');

  assert.equal(result.hash, SUBMITTED_HASH, 'the hash the server submitted, in case the wallet changed the transaction');
  assert.equal(result.transaction.successful, true);
  assert.equal(result.quote.id, 'q1.payload.mac');
  assert.equal(result.payment.destMin, '92.9000000');
  assert.equal(result.submission?.ledger, 1234);
});

test('pay() with an idempotency key gives each step a key derived from it', async () => {
  const { calls, client } = fake((call) => {
    const path = pathOf(call);
    if (path === '/v1/quotes') return json(200, quoteOk);
    if (path === '/v1/payments') return json(200, paymentJson);
    if (path === '/v1/transactions') return json(200, { network: 'testnet', hash: SUBMITTED_HASH, ledger: 1234, successful: true, explorer: 'x' });
    if (path === `/v1/transactions/${SUBMITTED_HASH}`) return json(200, transactionJson(SUBMITTED_HASH));
    return json(404, envelope('NOT_FOUND'));
  });
  const signer = { signTransaction: async () => ({ signedTxXdr: 'SIGNED-XDR' }) };
  const pay = () => client().pay({ from: 'USDC', to: 'EURC', amount: '100', source: SOURCE, signer, idempotencyKey: 'order-42' });
  await pay();
  await pay();
  const keys = calls.filter((c) => c.method === 'POST').map((c) => c.headers['idempotency-key']);
  assert.deepEqual(keys, ['order-42.quote', 'order-42.payment', 'order-42.submit', 'order-42.quote', 'order-42.payment', 'order-42.submit']);
});

test('pay() throws NO_SAFE_ROUTE with maxSafe when the quote is refused, and signs nothing', async () => {
  const reason = 'Best route pays 870 ARS, 9.00% below the oracle reference; the floor is 950 ARS';
  const refused = { ...quoteOk, verdict: 'no_safe_route', reason, id: null, expiresAt: null, maxSafe: { amount: '60.0000000', atLeast: false } };
  const { calls, client } = fake(() => json(200, refused));
  let signCalls = 0;
  const signer = {
    async signTransaction() {
      signCalls++;
      return 'never';
    },
  };

  const error = await rejection(client().pay({ from: 'USDC', to: 'ARS', amount: '1000', source: SOURCE, signer }));
  assert.equal(error.code, 'NO_SAFE_ROUTE');
  assert.equal(error.status, 422);
  assert.equal(error.message, reason);
  assert.equal(error.requestId, 'req_fake200');
  const details = error.details as RefusalDetails;
  assert.equal(details.verdict, 'no_safe_route');
  assert.deepEqual(details.maxSafe, { amount: '60.0000000', atLeast: false });
  assert.equal(details.quote.reason, reason);
  assert.equal(calls.length, 1, 'no payment is built');
  assert.equal(signCalls, 0);
});

test('pay() takes a plain string from the signer, and finds the transaction by hash when submit is ambiguous', async () => {
  let lookups = 0;
  const { calls, sleeps, client } = fake((call) => {
    const path = pathOf(call);
    if (path === '/v1/quotes') return json(200, quoteOk);
    if (path === '/v1/payments') return json(200, paymentJson);
    if (path === '/v1/transactions') return json(503, envelope('INTERNAL'));
    if (path === `/v1/transactions/${UNSIGNED_HASH}`) {
      return lookups++ === 0 ? json(404, envelope('NOT_FOUND')) : json(200, transactionJson(UNSIGNED_HASH));
    }
    return json(404, envelope('NOT_FOUND'));
  });
  const result = await client({ maxRetries: 0 }).pay({
    from: 'USDC',
    to: 'EURC',
    amount: '100',
    source: SOURCE,
    signer: { signTransaction: async () => 'SIGNED-XDR' },
  });
  assert.equal(result.submission, null);
  assert.equal(result.hash, UNSIGNED_HASH);
  assert.equal(result.transaction.ledger, 1234);
  assert.equal(calls.filter((c) => pathOf(c) === `/v1/transactions/${UNSIGNED_HASH}`).length, 2);
  assert.deepEqual(sleeps, [2000], 'polls every 2 s');
});

test('pay() reports a wallet refusal as SIGNER_ERROR and submits nothing', async () => {
  const { calls, client } = fake((call) => (pathOf(call) === '/v1/quotes' ? json(200, quoteOk) : json(200, paymentJson)));
  const error = await rejection(
    client().pay({
      from: 'USDC',
      to: 'EURC',
      amount: '100',
      source: SOURCE,
      // The SEP-43 shape (Varial, MetaMask): a refusal comes back as { error } rather than a throw.
      signer: { signTransaction: async () => ({ signedTxXdr: '', error: { message: 'User declined access' } }) },
    }),
  );
  assert.equal(error.code, 'SIGNER_ERROR');
  assert.match(error.message, /User declined access/);
  assert.deepEqual(calls.map(pathOf), ['/v1/quotes', '/v1/payments']);
});

test('keypairSigner signs locally and refuses another account', async () => {
  const keypair = Keypair.random();
  const signer = keypairSigner(keypair.secret());
  assert.deepEqual(await signer.getAddress(), { address: keypair.publicKey() });

  const tx = new TransactionBuilder(new Account(keypair.publicKey(), '1'), { fee: '100', networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.bumpSequence({ bumpTo: '2' }))
    .setTimeout(60)
    .build();
  const options = { networkPassphrase: Networks.TESTNET, address: keypair.publicKey() };
  const { signedTxXdr } = await signer.signTransaction(tx.toXDR(), options);
  assert.equal(TransactionBuilder.fromXDR(signedTxXdr, Networks.TESTNET).signatures.length, 1);
  // Ed25519 is deterministic: the same key over the same transaction gives the same envelope.
  tx.sign(keypair);
  assert.equal(signedTxXdr, tx.toXDR());

  const other = await rejection(signer.signTransaction(tx.toXDR(), { ...options, address: Keypair.random().publicKey() }));
  assert.equal(other.code, 'SIGNER_ERROR');
  assert.throws(
    () => keypairSigner('SNOTASECRET'),
    (e: unknown) => e instanceof PappusError && e.code === 'INVALID_SECRET' && !e.message.includes('SNOTASECRET'),
  );
});

// --- Money helpers -----------------------------------------------------------------

test('toUnits and fromUnits round-trip with the API rules', () => {
  assert.equal(toUnits('100.50'), 1_005_000_000n);
  assert.equal(toUnits(' 1 '), 10_000_000n);
  assert.equal(toUnits('0.0000001'), 1n);
  assert.equal(toUnits('2.5', 6), 2_500_000n);
  assert.equal(toUnits('0', 7, { allowZero: true }), 0n);
  assert.equal(fromUnits(1_005_000_000n), '100.5000000');
  assert.equal(fromUnits(1n), '0.0000001');
  assert.equal(fromUnits(-5n), '-0.0000005');
  assert.equal(fromUnits(42n, 0), '42');
  assert.equal(fromUnits(2_500_000n, 6), '2.500000');
  for (const value of ['0.0000001', '1', '100.5', '92233720368547.7580700', '123456789012345678901234567890.1234567']) {
    assert.equal(toUnits(fromUnits(toUnits(value))), toUnits(value), value);
  }
  for (const units of [1n, 10_000_000n, 123_456_789n, 2n ** 80n]) assert.equal(toUnits(fromUnits(units)), units);
});

test('toUnits and fromUnits reject bad input', () => {
  const invalid = (e: unknown) => e instanceof PappusError && e.code === 'INVALID_AMOUNT' && e.status === 0;
  for (const value of ['', ' ', '0', '0.0000000', '-1', '+1', '1e5', '.5', '5.', '1,000', '1.12345678', 'abc', '0x10']) {
    assert.throws(() => toUnits(value), invalid, JSON.stringify(value));
  }
  assert.throws(() => toUnits('1.5', 0), invalid);
  assert.throws(() => toUnits(1 as unknown as string), invalid, 'a JS number is refused');
  assert.throws(() => toUnits(1n as unknown as string), invalid);
  assert.throws(() => fromUnits(1 as unknown as bigint), invalid, 'fromUnits needs a bigint');
  assert.throws(() => toUnits('1', -1), (e: unknown) => e instanceof PappusError && e.code === 'INVALID_ARGUMENT');
  assert.throws(() => fromUnits(1n, 1.5), (e: unknown) => e instanceof PappusError && e.code === 'INVALID_ARGUMENT');
});

test('the client validates its options', () => {
  assert.throws(() => new Pappus({ network: 'devnet' as 'testnet' }), (e: unknown) => e instanceof PappusError && e.code === 'INVALID_NETWORK');
  assert.throws(() => new Pappus({ maxRetries: -1 }), (e: unknown) => e instanceof PappusError && e.code === 'INVALID_ARGUMENT');
  const pappus = new Pappus({ apiKey: 'sk_test_hidden', baseUrl: 'https://example.test///' });
  assert.equal(pappus.baseUrl, 'https://example.test');
  assert.equal(pappus.network, 'testnet');
  assert.ok(!JSON.stringify(pappus).includes('sk_test_hidden'), 'the API key is not on the object');
});

test('a key picks its network, and a contradicting network is refused up front', () => {
  assert.equal(new Pappus({ apiKey: 'sk_live_x' }).network, 'mainnet');
  assert.equal(new Pappus({ apiKey: 'pk_test_x' }).network, 'testnet');
  assert.equal(new Pappus({ apiKey: 'sk_live_x', network: 'mainnet' }).network, 'mainnet');
  assert.throws(() => new Pappus({ apiKey: 'sk_live_x', network: 'testnet' }), (e: unknown) => e instanceof PappusError && e.code === 'KEY_MODE_MISMATCH');
  assert.throws(() => new Pappus({ apiKey: 'sk_test_x', network: 'mainnet' }), (e: unknown) => e instanceof PappusError && e.code === 'KEY_MODE_MISMATCH');
});

test('payments.list and events.list send the paging parameters', async () => {
  const sent: Sent[] = [];
  const fetch: FetchLike = async (url, init) => {
    sent.push({ method: init?.method ?? 'GET', url: String(url), headers: init?.headers as Record<string, string> });
    return new Response(JSON.stringify({ data: [], hasMore: false }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const pappus = new Pappus({ apiKey: 'sk_test_x', baseUrl: 'https://api.test', fetch });
  await pappus.payments.list({ status: 'succeeded', limit: 10, startingAfter: 'abc' });
  await pappus.payments.retrieve('f'.repeat(64));
  await pappus.events.list({ type: 'payment.failed' });
  await pappus.events.retrieve('evt_1');
  assert.deepEqual(
    sent.map((r) => r.url),
    [
      'https://api.test/v1/payments?status=succeeded&limit=10&starting_after=abc',
      `https://api.test/v1/payments/${'f'.repeat(64)}`,
      'https://api.test/v1/events?type=payment.failed',
      'https://api.test/v1/events/evt_1',
    ],
  );
});

test('verifyWebhook accepts what the server signs, and nothing else', async () => {
  const secret = 'whsec_test_secret';
  const body = JSON.stringify({ id: 'evt_1', object: 'event', type: 'payment.succeeded', data: { id: 'abc' } });
  const now = 1_800_000_000;
  const header = signatureHeader(body, [secret], now);
  const event = await verifyWebhook(body, header, secret, { now: now * 1000 });
  assert.equal(event.type, 'payment.succeeded');
  // Bytes work as well as strings.
  assert.equal((await verifyWebhook(new TextEncoder().encode(body), header, secret, { now: now * 1000 })).id, 'evt_1');
  // During a rotation the header carries two signatures; either secret verifies.
  const rotated = signatureHeader(body, ['whsec_new', secret], now);
  assert.equal((await verifyWebhook(body, rotated, secret, { now: now * 1000 })).id, 'evt_1');
  assert.equal((await verifyWebhook(body, rotated, 'whsec_new', { now: now * 1000 })).id, 'evt_1');

  const refused = async (p: Promise<unknown>, pattern: RegExp) =>
    assert.rejects(p, (e: unknown) => e instanceof PappusError && e.code === 'INVALID_WEBHOOK_SIGNATURE' && pattern.test(e.message));
  await refused(verifyWebhook(body, header, 'whsec_other', { now: now * 1000 }), /no signature matches/);
  await refused(verifyWebhook(body.replace('abc', 'abd'), header, secret, { now: now * 1000 }), /no signature matches/);
  await refused(verifyWebhook(body, header, secret, { now: (now + 301) * 1000 }), /more than the 300 s/);
  await refused(verifyWebhook(body, undefined, secret), /missing/);
  await refused(verifyWebhook(body, 'v1=zz', secret), /malformed/);
  // The time check can be turned off, for replaying stored deliveries.
  assert.equal((await verifyWebhook(body, header, secret, { toleranceSec: null })).id, 'evt_1');
  // Same algorithm, computed independently.
  const v1 = createHmac('sha256', secret).update(`${now}.${body}`).digest('hex');
  assert.equal(header, `t=${now},v1=${v1}`);
});

test('the SDK lists the same event types the server emits', () => {
  assert.deepEqual([...WEBHOOK_EVENT_TYPES].sort(), Object.keys(EVENT_TYPES).filter((t) => t !== 'ping').sort());
});

test('rate locks and status: each method calls its route, with the client network as the default', async () => {
  const { calls, client } = fake(() => json(200, { ok: true }));
  const pappus = client();
  const terms = { currency: 'ARS', side: 'buy_usd' as const, amount: '100', tenor: '30d', capPercent: '20' };
  await pappus.hedges.markets();
  await pappus.hedges.quote(terms);
  await pappus.hedges.create({ ...terms, account: 'GACCOUNT', maxSlippagePercent: '0.5' });
  await pappus.hedges.list({ account: 'GACCOUNT' });
  await pappus.hedges.retrieve('hg_7');
  await pappus.hedges.settle('hg_7', { account: 'GACCOUNT' });
  await pappus.hedges.claim({ account: 'GACCOUNT' });
  await pappus.status.get();
  const seen = calls.map((c) => `${c.method} ${pathOf(c)}${new URL(c.url).search}`);
  assert.deepEqual(seen, [
    'GET /v1/hedges/markets?network=testnet',
    'POST /v1/hedges/quote',
    'POST /v1/hedges',
    'GET /v1/hedges?network=testnet&account=GACCOUNT',
    'GET /v1/hedges/hg_7?network=testnet',
    'POST /v1/hedges/hg_7/settle',
    'POST /v1/hedges/claim',
    'GET /v1/status',
  ]);
  assert.deepEqual(bodyOf(calls[1]), { ...terms, network: 'testnet' });
  assert.deepEqual(bodyOf(calls[2]), { ...terms, account: 'GACCOUNT', maxSlippagePercent: '0.5', network: 'testnet' });
  assert.deepEqual(bodyOf(calls[5]), { account: 'GACCOUNT', network: 'testnet' });
  assert.deepEqual(bodyOf(calls[6]), { account: 'GACCOUNT', network: 'testnet' });
  assert.ok(calls.filter((c) => c.method === 'POST').every((c) => UUID.test(c.headers['idempotency-key'])), 'POSTs carry an Idempotency-Key');
  await assert.rejects(pappus.hedges.retrieve(''), (e: unknown) => e instanceof PappusError && e.code === 'INVALID_ARGUMENT');
});

test('swaps: each method calls its route, with the client network as the default', async () => {
  const { calls, client } = fake(() => json(200, { ok: true }));
  const pappus = client();
  const terms = { sell: 'USDC', buy: 'ARS', amount: '10' };
  await pappus.swaps.markets();
  await pappus.swaps.quote(terms);
  await pappus.swaps.create({ ...terms, account: 'GACCOUNT', maxSlippagePercent: '1' });
  assert.deepEqual(
    calls.map((c) => `${c.method} ${pathOf(c)}${new URL(c.url).search}`),
    ['GET /v1/swaps/markets?network=testnet', 'POST /v1/swaps/quote', 'POST /v1/swaps'],
  );
  assert.deepEqual(bodyOf(calls[1]), { ...terms, network: 'testnet' });
  assert.deepEqual(bodyOf(calls[2]), { ...terms, account: 'GACCOUNT', maxSlippagePercent: '1', network: 'testnet' });
  assert.ok(calls.filter((c) => c.method === 'POST').every((c) => UUID.test(c.headers['idempotency-key'])), 'POSTs carry an Idempotency-Key');
});

test('rate locks refuse mainnet with TESTNET_ONLY', async () => {
  const pappus = new Pappus({ baseUrl: base });
  const error = await rejection(pappus.hedges.markets({ network: 'mainnet' }));
  assert.equal(error.code, 'TESTNET_ONLY');
});
