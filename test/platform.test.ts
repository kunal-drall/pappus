// The developer platform end to end, with no network: passkey sign-up and
// sign-in against a simulated authenticator, API keys and their rules, the
// request log, webhooks delivered to a local receiver, and the payment ledger.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { openDatabase, run, useDatabase } from '../src/db.ts';
import { startServer } from '../src/server.ts';
import { BACKOFF_SEC, deliverDue, emit, isPrivateAddress, signatureHeader, validateUrl } from '../src/webhooks.ts';
import { decodeCbor } from '../src/webauthn.ts';
import { settle, trackBuiltPayment, trackSubmission } from '../src/ledger.ts';
import { signQuote } from '../src/tokens.ts';

useDatabase(openDatabase(':memory:'));
process.env.PAPPUS_WEBHOOK_ALLOW_PRIVATE = '1';

let base = '';
let origin = '';
let server: Server;

before(async () => {
  server = await startServer(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  origin = base;
});
after(() => server.close());

// --- A simulated authenticator ---------------------------------------------------

function head(major: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  const b = Buffer.alloc(3);
  b[0] = (major << 5) | 25;
  b.writeUInt16BE(n, 1);
  return b;
}

type C = number | string | Uint8Array | Map<C, C>;
function cbor(v: C): Buffer {
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === 'string') return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (v instanceof Uint8Array) return Buffer.concat([head(2, v.length), Buffer.from(v)]);
  return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
}

const sha256 = (d: Uint8Array | string) => createHash('sha256').update(d).digest();
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64url');

class Authenticator {
  readonly id = randomBytes(16);
  readonly alg: 'ES256' | 'EdDSA';
  private readonly key: KeyObject;
  private readonly pub: KeyObject;
  counter = 0;
  constructor(alg: 'ES256' | 'EdDSA' = 'ES256') {
    this.alg = alg;
    const pair = alg === 'ES256' ? generateKeyPairSync('ec', { namedCurve: 'P-256' }) : generateKeyPairSync('ed25519');
    this.key = pair.privateKey;
    this.pub = pair.publicKey;
  }
  private cose(): Map<C, C> {
    const jwk = this.pub.export({ format: 'jwk' }) as { x: string; y?: string };
    if (this.alg === 'ES256') {
      return new Map<C, C>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y!, 'base64url')]]);
    }
    return new Map<C, C>([[1, 1], [3, -8], [-1, 6], [-2, Buffer.from(jwk.x, 'base64url')]]);
  }
  create(options: { publicKey: { challenge: string; rp: { id: string } } }, at = origin) {
    const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: options.publicKey.challenge, origin: at }));
    const count = Buffer.alloc(4);
    count.writeUInt32BE(this.counter);
    const len = Buffer.alloc(2);
    len.writeUInt16BE(this.id.length);
    const authData = Buffer.concat([sha256(options.publicKey.rp.id), Buffer.from([0x45]), count, Buffer.alloc(16), len, this.id, cbor(this.cose())]);
    const attestationObject = cbor(new Map<C, C>([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
    return { id: b64(this.id), rawId: b64(this.id), type: 'public-key', response: { clientDataJSON: b64(clientDataJSON), attestationObject: b64(attestationObject), transports: ['internal'] } };
  }
  get(options: { publicKey: { challenge: string; rpId: string } }, at = origin, counter = ++this.counter) {
    const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: options.publicKey.challenge, origin: at }));
    const count = Buffer.alloc(4);
    count.writeUInt32BE(counter);
    const authData = Buffer.concat([sha256(options.publicKey.rpId), Buffer.from([0x05]), count]);
    const signed = Buffer.concat([authData, sha256(clientDataJSON)]);
    const signature = this.alg === 'ES256' ? sign('sha256', signed, this.key) : sign(null, signed, this.key);
    return { id: b64(this.id), rawId: b64(this.id), type: 'public-key', response: { clientDataJSON: b64(clientDataJSON), authenticatorData: b64(authData), signature: b64(signature) } };
  }
}

// --- Console helpers ---------------------------------------------------------------

async function call(path: string, init: { method?: string; body?: unknown; cookie?: string; origin?: string | null; auth?: string } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (init.origin !== null) headers.origin = init.origin ?? origin;
  if (init.cookie) headers.cookie = init.cookie;
  if (init.auth) headers.authorization = `Bearer ${init.auth}`;
  const res = await fetch(base + path, { method: init.method ?? (init.body === undefined ? 'GET' : 'POST'), headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
  const body = (await res.json()) as Record<string, any>;
  return { status: res.status, body, headers: res.headers };
}

const cookieOf = (headers: Headers) => headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');

async function signUp(auth = new Authenticator(), workspaceName = 'Acme Remit') {
  const options = await call('/console/api/auth/signup/options', { body: { workspaceName } });
  assert.equal(options.status, 200, JSON.stringify(options.body));
  const verified = await call('/console/api/auth/signup/verify', { body: { credential: auth.create(options.body as never) } });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  return { auth, cookie: cookieOf(verified.headers), body: verified.body };
}

// --- Passkeys ------------------------------------------------------------------------

test('sign-up with a passkey makes a workspace, a first test key and a recovery code', async () => {
  const { cookie, body } = await signUp();
  assert.match(cookie, /^pappus_session=ps_/);
  assert.equal(body.workspace.name, 'Acme Remit');
  assert.match(body.firstKey.secret, /^sk_test_[0-9A-Za-z]{32}$/);
  assert.equal(body.firstKey.key.preview, `${body.firstKey.secret.slice(0, 8)}…${body.firstKey.secret.slice(-4)}`);
  assert.match(body.recoveryCode, /^[0-9A-Z]{5}(-[0-9A-Z]{5}){3}$/);
  const session = await call('/console/api/session', { cookie });
  assert.equal(session.status, 200);
  assert.equal(session.body.signedIn, true);
  assert.equal(session.body.passkeys.length, 1);
  assert.deepEqual((await call('/console/api/session')).body, { signedIn: false });
});

test('sign-in works with ES256 and EdDSA passkeys, once per challenge', async () => {
  for (const alg of ['ES256', 'EdDSA'] as const) {
    const { auth } = await signUp(new Authenticator(alg), `Shop ${alg}`);
    const options = await call('/console/api/auth/signin/options', { body: {} });
    const assertion = auth.get(options.body as never);
    const ok = await call('/console/api/auth/signin/verify', { body: { credential: assertion } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.workspace.name, `Shop ${alg}`);
    const replay = await call('/console/api/auth/signin/verify', { body: { credential: assertion } });
    assert.equal(replay.body.error.code, 'CHALLENGE_EXPIRED');
  }
});

test('sign-in refuses another origin, a counter that goes backwards and unknown passkeys', async () => {
  const { auth } = await signUp();
  let options = await call('/console/api/auth/signin/options', { body: {} });
  const foreign = await call('/console/api/auth/signin/verify', { body: { credential: auth.get(options.body as never, 'https://evil.example') } });
  assert.equal(foreign.body.error.code, 'INVALID_ORIGIN');

  options = await call('/console/api/auth/signin/options', { body: {} });
  assert.equal((await call('/console/api/auth/signin/verify', { body: { credential: auth.get(options.body as never, origin, 10) } })).status, 200);
  options = await call('/console/api/auth/signin/options', { body: {} });
  const cloned = await call('/console/api/auth/signin/verify', { body: { credential: auth.get(options.body as never, origin, 5) } });
  assert.equal(cloned.body.error.code, 'INVALID_CREDENTIAL');

  options = await call('/console/api/auth/signin/options', { body: {} });
  const stranger = await call('/console/api/auth/signin/verify', { body: { credential: new Authenticator().get(options.body as never) } });
  assert.equal(stranger.body.error.code, 'UNKNOWN_PASSKEY');
});

test('the recovery code signs in once and is replaced', async () => {
  const { body } = await signUp();
  const first = await call('/console/api/auth/recover', { body: { code: body.recoveryCode.toLowerCase() } });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.notEqual(first.body.recoveryCode, body.recoveryCode);
  const again = await call('/console/api/auth/recover', { body: { code: body.recoveryCode } });
  assert.equal(again.body.error.code, 'INVALID_RECOVERY_CODE');
});

test('console writes need our origin and JSON, and data needs a session', async () => {
  const { cookie } = await signUp();
  assert.equal((await call('/console/api/keys', { body: {}, cookie, origin: null })).body.error.code, 'FORBIDDEN_ORIGIN');
  assert.equal((await call('/console/api/keys', { body: {}, cookie, origin: 'https://evil.example' })).body.error.code, 'FORBIDDEN_ORIGIN');
  assert.equal((await call('/console/api/keys')).body.error.code, 'UNAUTHENTICATED');
  const res = await fetch(`${base}/console/api/keys`, { headers: { cookie } });
  assert.equal(res.headers.get('access-control-allow-origin'), null, 'no CORS on cookie routes');
  assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('a developer can add a second passkey, but not remove the last one', async () => {
  const { cookie, body } = await signUp();
  const only = body.passkeys[0].id;
  assert.equal((await call(`/console/api/passkeys/${only}`, { method: 'DELETE', cookie })).body.error.code, 'LAST_PASSKEY');
  const second = new Authenticator('EdDSA');
  const options = await call('/console/api/passkeys/options', { body: {}, cookie });
  const added = await call('/console/api/passkeys/verify', { body: { credential: second.create(options.body as never), name: 'Backup key' }, cookie });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.deepEqual(added.body.passkeys.map((p: { name: string }) => p.name).slice(-1), ['Backup key']);
  assert.equal((await call(`/console/api/passkeys/${only}`, { method: 'DELETE', cookie })).status, 200);
});

// --- API keys --------------------------------------------------------------------------

test('a key picks the network from its mode and refuses the other one', async () => {
  const { cookie, body } = await signUp();
  const test = body.firstKey.secret as string;
  const live = (await call('/console/api/keys', { body: { name: 'Prod', mode: 'live' }, cookie })).body.secret as string;
  assert.match(live, /^sk_live_/);

  assert.equal((await call('/v1/pairs', { auth: test })).body.network, 'testnet');
  assert.equal((await call('/v1/pairs', { auth: live })).body.network, 'mainnet');
  const mismatch = await call('/v1/pairs?network=testnet', { auth: live });
  assert.equal(mismatch.status, 403);
  assert.equal(mismatch.body.error.code, 'KEY_MODE_MISMATCH');
  assert.equal((await call('/v1/faucet', { body: {}, auth: live })).body.error.code, 'KEY_MODE_MISMATCH');
});

test('bad, revoked and publishable keys get clear refusals', async () => {
  const { cookie, body } = await signUp();
  assert.equal((await call('/v1/pairs', { auth: 'sk_test_nope' })).body.error.code, 'INVALID_API_KEY');
  assert.equal((await call('/v1/pairs', { auth: `sk_test_${'a'.repeat(32)}` })).body.error.code, 'INVALID_API_KEY');

  const pk = (await call('/console/api/keys', { body: { kind: 'publishable', allowedOrigins: ['https://shop.example'] }, cookie })).body;
  assert.match(pk.secret, /^pk_test_/);
  assert.equal(pk.key.preview, pk.secret, 'publishable keys are shown in full');
  assert.equal((await call('/v1/pairs', { auth: pk.secret, origin: 'https://shop.example' })).status, 200);
  assert.equal((await call('/v1/pairs', { auth: pk.secret, origin: 'https://other.example' })).body.error.code, 'ORIGIN_NOT_ALLOWED');
  assert.equal((await call('/v1/faucet', { body: {}, auth: pk.secret, origin: 'https://shop.example' })).body.error.code, 'PUBLISHABLE_KEY_NOT_ALLOWED');

  const secret = body.firstKey;
  await call(`/console/api/keys/${secret.key.id}/revoke`, { body: {}, cookie });
  assert.equal((await call('/v1/pairs', { auth: secret.secret })).body.error.code, 'API_KEY_REVOKED');
  assert.equal((await call('/v1/payments')).body.error.code, 'UNAUTHENTICATED');
});

test('rolling a key revokes the old one and keeps its name', async () => {
  const { cookie, body } = await signUp();
  const rolled = await call(`/console/api/keys/${body.firstKey.key.id}/roll`, { body: {}, cookie });
  assert.equal(rolled.body.key.name, 'Default test key');
  assert.notEqual(rolled.body.secret, body.firstKey.secret);
  assert.equal((await call('/v1/pairs', { auth: body.firstKey.secret })).body.error.code, 'API_KEY_REVOKED');
  assert.equal((await call('/v1/pairs', { auth: rolled.body.secret })).status, 200);
});

test('requests with a key show in the log with their bodies, and in usage', async () => {
  const { cookie, body } = await signUp();
  const key = body.firstKey.secret as string;
  const ok = await call('/v1/pairs', { auth: key });
  const bad = await call('/v1/quotes', { body: { from: 'USDC', to: 'NOPE', amount: '1' }, auth: key });
  assert.equal(bad.status, 400);
  const logs = await call('/console/api/logs?mode=test', { cookie });
  assert.equal(logs.body.data.length, 2);
  assert.deepEqual(logs.body.data.map((l: { route: string }) => l.route).sort(), ['/v1/pairs', '/v1/quotes']);
  const failed = await call('/console/api/logs?mode=test&status=failed', { cookie });
  assert.equal(failed.body.data.length, 1);
  const detail = await call(`/console/api/logs/${bad.headers.get('x-request-id')}`, { cookie });
  assert.match(detail.body.requestBody, /NOPE/);
  assert.match(detail.body.responseBody, /"code"/);
  assert.equal(detail.body.errorCode, bad.body.error.code);
  assert.equal(ok.headers.get('x-request-id'), logs.body.data.find((l: { route: string }) => l.route === '/v1/pairs').id);
  const usage = await call('/console/api/usage?mode=test&days=7', { cookie });
  assert.equal(usage.body.total, 2);
  assert.equal(usage.body.errors, 1);
  // Another workspace sees none of it.
  const other = await signUp();
  assert.equal((await call('/console/api/logs?mode=test', { cookie: other.cookie })).body.data.length, 0);
});

test('cash-outs started in the console belong to the workspace and list there', async () => {
  const { cookie, body } = await signUp(new Authenticator(), 'Cash desk');
  const workspaceId = body.workspace.id as string;
  assert.deepEqual((await call('/console/api/cashouts?mode=test', { cookie })).body.data, []);

  // The route runs with the session: it reaches createCashout's own checks, and needs a session.
  const start = { network: 'testnet', anchor: 'testanchor', account: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7', asset: 'USDC' };
  const noChallenge = await call('/console/api/cashouts', { body: start, cookie });
  assert.equal(noChallenge.status, 400);
  assert.equal(noChallenge.body.error.code, 'INVALID_CHALLENGE');
  assert.equal((await call('/console/api/cashouts', { body: start })).status, 401);

  run(
    `INSERT INTO cashouts (id, workspace_id, mode, network, anchor, account, asset, amount, anchor_tx_id, status, anchor_status, created_at, updated_at)
     VALUES ('co_console1', ?, 'test', 'testnet', 'testanchor', ?, 'USDC', '5', 'atx', 'completed', 'completed', 1, 1),
            ('co_console2', ?, 'live', 'mainnet', 'anclap', ?, 'ARS', '900', 'atx2', 'needs_info', 'incomplete', 2, 2)`,
    workspaceId,
    start.account,
    workspaceId,
    start.account,
  );
  const test = (await call('/console/api/cashouts?mode=test', { cookie })).body.data;
  assert.deepEqual(test.map((c: { id: string }) => c.id), ['co_console1']);
  const live = (await call('/console/api/cashouts?mode=live', { cookie })).body.data;
  assert.deepEqual(live.map((c: { id: string; status: string }) => [c.id, c.status]), [['co_console2', 'needs_info']]);
  const other = await signUp();
  assert.deepEqual((await call('/console/api/cashouts?mode=test', { cookie: other.cookie })).body.data, []);
});

test('an idempotent retry replays the stored answer, and a changed body is refused', async () => {
  const { body } = await signUp();
  const key = body.firstKey.secret as string;
  const send = (amount: string) =>
    fetch(`${base}/v1/quotes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'idempotency-key': 'order-1' },
      body: JSON.stringify({ from: 'USDC', to: 'NOPE', amount }),
    });
  const first = await send('1');
  await new Promise((r) => setTimeout(r, 20));
  const again = await send('1');
  assert.equal(again.headers.get('idempotent-replayed'), 'true');
  assert.deepEqual(await again.json(), await first.json());
  assert.equal(((await (await send('2')).json()) as { error: { code: string } }).error.code, 'IDEMPOTENCY_KEY_REUSED');
});

// --- Webhooks ----------------------------------------------------------------------------

test('webhook urls must be public, and https for live endpoints', () => {
  delete process.env.PAPPUS_WEBHOOK_ALLOW_PRIVATE;
  try {
    for (const url of ['http://localhost:3000/x', 'http://127.0.0.1/x', 'http://10.1.2.3/x', 'http://[::1]/x', 'https://metadata.internal/x', 'ftp://example.com/x']) {
      assert.throws(() => validateUrl(url, 'test'), { code: 'INVALID_WEBHOOK_URL' }, url);
    }
    assert.throws(() => validateUrl('http://example.com/hook', 'live'), { code: 'INVALID_WEBHOOK_URL' });
    assert.equal(validateUrl('https://example.com/hook#x', 'live'), 'https://example.com/hook');
    assert.ok(isPrivateAddress('169.254.169.254'));
    assert.ok(isPrivateAddress('::ffff:10.0.0.1'));
    assert.ok(!isPrivateAddress('93.184.216.34'));
  } finally {
    process.env.PAPPUS_WEBHOOK_ALLOW_PRIVATE = '1';
  }
});

function receiver(status: () => number) {
  const got: Array<{ headers: Record<string, string | string[] | undefined>; body: string }> = [];
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      got.push({ headers: req.headers, body });
      res.writeHead(status()).end('ok');
    });
  });
  return new Promise<{ url: string; got: typeof got; close: () => void }>((resolve) =>
    srv.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/hook`, got, close: () => srv.close() })),
  );
}

test('events reach subscribed endpoints, signed, and a failure is retried with backoff', async () => {
  const { cookie, body } = await signUp();
  const workspaceId = body.workspace.id as string;
  let answer = 500;
  const hook = await receiver(() => answer);
  try {
    const created = await call('/console/api/webhooks', { body: { url: hook.url, events: ['payment.succeeded'], mode: 'test' }, cookie });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const secret = created.body.secret as string;
    assert.match(secret, /^whsec_/);
    assert.equal((await call(`/console/api/webhooks/${created.body.endpoint.id}/secret`, { cookie })).body.secret, secret);

    emit(workspaceId, 'test', 'agent.added', { account: 'C...' }); // not subscribed
    emit(workspaceId, 'live', 'payment.succeeded', { id: 'x' }); // other mode
    const event = emit(workspaceId, 'test', 'payment.succeeded', { id: 'abc', delivered: '10.5' });
    await deliverDue();
    assert.equal(hook.got.length, 1);
    const sent = hook.got[0];
    assert.equal(sent.headers['pappus-event-type'], 'payment.succeeded');
    assert.equal(sent.headers['pappus-event-id'], event.id);
    const [t, v1] = String(sent.headers['pappus-signature']).split(',');
    const expected = createHmac('sha256', secret).update(`${t.slice(2)}.${sent.body}`).digest('hex');
    assert.equal(v1, `v1=${expected}`);
    assert.deepEqual(JSON.parse(sent.body).data, { id: 'abc', delivered: '10.5' });

    const deliveries = await call(`/console/api/webhooks/${created.body.endpoint.id}/deliveries`, { cookie });
    const d = deliveries.body.data[0];
    assert.equal(d.status, 'pending');
    assert.equal(d.attempts, 1);
    assert.equal(d.responseStatus, 500);
    const wait = Date.parse(d.nextAttemptAt) - Date.parse(d.updatedAt);
    assert.ok(Math.abs(wait - BACKOFF_SEC[1] * 1000) < 2000, `retry in ${wait} ms`);

    answer = 200;
    await deliverDue(Date.now() + BACKOFF_SEC[1] * 1000 + 1000);
    assert.equal(hook.got.length, 2);
    assert.equal(hook.got[1].headers['pappus-delivery-attempt'], '2');
    assert.equal((await call(`/console/api/webhooks/${created.body.endpoint.id}/deliveries`, { cookie })).body.data[0].status, 'succeeded');

    const ping = await call(`/console/api/webhooks/${created.body.endpoint.id}/test`, { body: {}, cookie });
    assert.equal(ping.body.status, 'succeeded');
    assert.equal(ping.body.eventType, 'ping');
  } finally {
    hook.close();
  }
});

test('a rotated secret keeps signing alongside the new one for a day', async () => {
  const { cookie } = await signUp();
  const hook = await receiver(() => 200);
  try {
    const created = await call('/console/api/webhooks', { body: { url: hook.url }, cookie });
    const rotated = await call(`/console/api/webhooks/${created.body.endpoint.id}/secret`, { body: {}, cookie });
    assert.notEqual(rotated.body.secret, created.body.secret);
    await call(`/console/api/webhooks/${created.body.endpoint.id}/test`, { body: {}, cookie });
    const header = String(hook.got[0].headers['pappus-signature']);
    assert.equal(header.split(',').filter((p) => p.startsWith('v1=')).length, 2);
    const t = header.split(',')[0].slice(2);
    assert.equal(signatureHeader(hook.got[0].body, [rotated.body.secret, created.body.secret], Number(t)), header);
  } finally {
    hook.close();
  }
});

// --- Payments ledger -----------------------------------------------------------------------

test('a payment built with a key is followed to its outcome and announced', async (t) => {
  const { cookie, body } = await signUp();
  const key = { id: body.firstKey.key.id, workspaceId: body.workspace.id, mode: 'test' as const, kind: 'secret' as const };
  const fixtures = JSON.parse(readFileSync(new URL('./fixtures/testnet-payments.json', import.meta.url), 'utf8'));
  const settled = fixtures.settled;
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes(`/transactions/${settled.hash}`)) return new Response(JSON.stringify(settled), { status: 200 });
    return realFetch(input, init);
  });
  trackBuiltPayment(
    key,
    { hash: settled.hash, network: 'testnet', destMin: '1.0', expectedOut: '2.0', expiresAt: new Date(Date.now() + 60_000).toISOString(), quote: { from: { code: 'USDC' }, to: { code: 'ARS' }, amount: '5' } },
    { source: 'GA...', destination: 'GB...' },
  );
  assert.equal(await settle(settled.hash), 'succeeded');
  const payments = await call('/console/api/payments?mode=test', { cookie });
  assert.equal(payments.body.data[0].status, 'succeeded');
  assert.equal(payments.body.data[0].from, 'USDC');
  assert.ok(payments.body.data[0].delivered);
  const events = await call('/console/api/events?mode=test', { cookie });
  assert.equal(events.body.data[0].type, 'payment.succeeded');
  assert.equal(events.body.data[0].data.id, settled.hash);
  // The same data over the public API with the secret key.
  const viaApi = await call(`/v1/payments/${settled.hash}`, { auth: body.firstKey.secret });
  assert.equal(viaApi.body.status, 'succeeded');
  const list = await call('/v1/events?type=payment.succeeded', { auth: body.firstKey.secret });
  assert.equal(list.body.data.length, 1);
});

test('a Horizon error is not an outcome, and two checks racing announce a payment once', async (t) => {
  const { cookie, body } = await signUp(new Authenticator(), 'Race shop');
  const key = { id: body.firstKey.key.id, workspaceId: body.workspace.id, mode: 'test' as const, kind: 'secret' as const };
  const fixtures = JSON.parse(readFileSync(new URL('./fixtures/testnet-payments.json', import.meta.url), 'utf8'));
  const hash = 'ab'.repeat(32);
  let horizon: () => Response = () => new Response(JSON.stringify({ status: 429, title: 'Rate Limit Exceeded' }), { status: 429 });
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    if (String(input).includes(`/transactions/${hash}`)) return horizon();
    return realFetch(input, init);
  });
  trackBuiltPayment(
    key,
    { hash, network: 'testnet', destMin: '1.0', expectedOut: '2.0', expiresAt: new Date(Date.now() + 60_000).toISOString(), quote: { from: { code: 'USDC' }, to: { code: 'ARS' }, amount: '5' } },
    { source: 'GA...', destination: 'GB...' },
  );
  await assert.rejects(settle(hash), /Horizon answered 429/);
  assert.equal((await call('/console/api/payments?mode=test', { cookie })).body.data[0].status, 'created');

  horizon = () => new Response(JSON.stringify(fixtures.settled), { status: 200 });
  const outcomes = await Promise.all([settle(hash), settle(hash), settle(hash)]);
  assert.deepEqual(outcomes, ['succeeded', 'succeeded', 'succeeded']);
  const events = await call('/console/api/events?mode=test', { cookie });
  assert.equal(events.body.data.filter((e: { type: string }) => e.type === 'payment.succeeded').length, 1);
});

test('a submitted transaction that never lands expires after its time bound', async (t) => {
  const { cookie, body } = await signUp(new Authenticator(), 'Lost shop');
  const key = { id: body.firstKey.key.id, workspaceId: body.workspace.id, mode: 'test' as const, kind: 'secret' as const };
  const hash = 'cd'.repeat(32);
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    if (String(input).includes(`/transactions/${hash}`)) return new Response('{}', { status: 404 });
    return realFetch(input, init);
  });
  const now = Date.now();
  trackSubmission(key, 'testnet', hash, now - 10 * 60_000, now);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(await settle(hash, now), 'expired');
  const events = await call('/console/api/events?mode=test', { cookie });
  assert.deepEqual(events.body.data.map((e: { type: string }) => e.type), ['payment.expired']);
});

test('removing a passkey signs out every other session', async () => {
  const { cookie: first, body } = await signUp(new Authenticator(), 'Two devices');
  const laptop = new Authenticator('EdDSA');
  const options = await call('/console/api/passkeys/options', { body: {}, cookie: first });
  assert.equal((await call('/console/api/passkeys/verify', { body: { credential: laptop.create(options.body as never) }, cookie: first })).status, 200);
  const signin = await call('/console/api/auth/signin/options', { body: {} });
  const second = await call('/console/api/auth/signin/verify', { body: { credential: laptop.get(signin.body as never) } });
  const laptopCookie = cookieOf(second.headers);
  assert.equal((await call('/console/api/session', { cookie: laptopCookie })).body.signedIn, true);
  // The laptop is lost: from the first device, its passkey is removed.
  const laptopKey = (await call('/console/api/session', { cookie: first })).body.passkeys.find((p: { id: string }) => p.id !== body.passkeys[0].id).id;
  assert.equal((await call(`/console/api/passkeys/${laptopKey}`, { method: 'DELETE', cookie: first })).status, 200);
  assert.deepEqual((await call('/console/api/session', { cookie: laptopCookie })).body, { signedIn: false });
  assert.equal((await call('/console/api/session', { cookie: first })).body.signedIn, true);
});

test('a quote id decides which network a key is checked against', async () => {
  const { cookie } = await signUp(new Authenticator(), 'Mode shop');
  const live = (await call('/console/api/keys', { body: { name: 'Prod', mode: 'live' }, cookie })).body.secret as string;
  const quoteId = signQuote({ network: 'testnet', from: 'USDC', to: 'EURC', amountIn: 10_000_000n, feeBps: 0, toleranceBps: 50, minOut: 9_000_000n, expiresAt: Math.floor(Date.now() / 1000) + 60 });
  const account = 'GAHK7EEG2WWHVKDNT4CEQFZGKF2LGDSW2IVM4S5DP42RBW3K6BTODB4A';
  // A live key can't spend a testnet quote, whether or not the body names a network.
  const bare = await call('/v1/payments', { body: { quoteId, source: account, destination: account }, auth: live });
  assert.equal(bare.status, 403, JSON.stringify(bare.body));
  assert.equal(bare.body.error.code, 'KEY_MODE_MISMATCH');
  const named = await call('/v1/payments', { body: { quoteId, source: account, destination: account, network: 'mainnet' }, auth: live });
  assert.equal(named.status, 400, JSON.stringify(named.body));
  assert.equal(named.body.error.code, 'INVALID_NETWORK');
  const test = (await call('/console/api/keys', { body: { name: 'Dev', mode: 'test' }, cookie })).body.secret as string;
  const odd = await call('/v1/payments', { body: { quoteId, source: account, destination: account, network: 'mainnet' }, auth: test });
  assert.equal(odd.body.error.code, 'INVALID_NETWORK');
});

test('CBOR decoding rejects what attestation objects never contain', () => {
  assert.throws(() => decodeCbor(Buffer.from([0x9f])), /indefinite/);
  assert.throws(() => decodeCbor(Buffer.from([0xfb, 0, 0, 0, 0, 0, 0, 0, 0])), /floats/);
  assert.throws(() => decodeCbor(Buffer.from([0x58, 10, 1])), /truncated/);
});
