// HTTP behaviour that needs no network: routing, validation, error shape.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { errorResult, startServer } from '../src/server.ts';
import { PappusError } from '../src/errors.ts';

let base = '';
let close: () => void = () => {};

before(async () => {
  const server = await startServer(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});
after(() => close());

const post = (path: string, body: unknown) =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('health and index', async () => {
  const health = (await (await fetch(`${base}/health`)).json()) as { ok: boolean; database: string; version: string };
  assert.equal(health.ok, true);
  assert.equal(health.database, 'ok');
  assert.match(health.version, /^\d+\.\d+\.\d+$/);
  const index = (await (await fetch(`${base}/v1`)).json()) as { endpoints: Record<string, string> };
  assert.ok('POST /v1/quotes' in index.endpoints);
});

test('pairs lists both directions with their feeds', async () => {
  const body = (await (await fetch(`${base}/v1/pairs?network=mainnet`)).json()) as {
    pairs: Array<{ from: string; to: string; feeds: Array<{ name: string }> }>;
  };
  const ids = body.pairs.map((p) => `${p.from}->${p.to}`);
  for (const id of ['USDC->EURC', 'EURC->USDC', 'USDC->ARS', 'USDC->NGNC']) assert.ok(ids.includes(id), id);
  assert.ok(!ids.includes('EURC->ARS'), 'only USDC pairs with local coins');
  assert.deepEqual(body.pairs[0].feeds.map((f) => f.name), ['fiat', 'market', 'dex']);
  const ars = (body.pairs as unknown as Array<{ from: string; to: string; limits: { maxBasisBps: number }; defaultToleranceBps: number }>).find(
    (p) => p.from === 'USDC' && p.to === 'ARS',
  );
  assert.equal(ars?.limits.maxBasisBps, 1200);
  assert.equal(ars?.defaultToleranceBps, 200);
});

test('errors have a stable shape and status', async () => {
  const cases: Array<[Promise<Response>, number, string]> = [
    [fetch(`${base}/v1/unknown`), 404, 'NOT_FOUND'],
    [post('/v1/quotes', { from: 'USDC', to: 'USDC', amount: '1' }), 400, 'SAME_ASSET'],
    [post('/v1/payments', { from: 'USDC', to: 'EURC', amount: '1', source: 'nope' }), 400, 'INVALID_ACCOUNT'],
    [post('/v1/transactions', { xdr: 'AAAA' }), 400, 'INVALID_XDR'],
    [post('/v1/deposits/cctp', { sourceChain: 'solana', amount: '1', recipient: 'x' }), 400, 'UNSUPPORTED_CHAIN'],
    [fetch(`${base}/v1/transactions/xyz`), 400, 'INVALID_HASH'],
    [fetch(`${base}/v1/quotes`, { method: 'POST', body: '[1,2]' }), 400, 'INVALID_JSON'],
  ];
  for (const [request, status, code] of cases) {
    const res = await request;
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(res.status, status, code);
    assert.equal(body.error.code, code);
  }
});

// fetch() normalises dot segments before sending, so traversal attempts go out on a raw request.
async function rawStatus(path: string): Promise<number> {
  const { request } = await import('node:http');
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = request({ hostname, port, path, method: 'GET' }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

test('serves the pages, assets and the browser crypto modules', async () => {
  for (const [path, type] of [
    ['/', 'text/html'],
    ['/dashboard', 'text/html'],
    ['/docs', 'text/html'],
    ['/assets/pappus.css', 'text/css'],
    ['/assets/fonts/schibsted-grotesk.woff2', 'font/woff2'],
    ['/vendor/@noble/post-quantum/ml-dsa.js', 'text/javascript'],
    ['/vendor/@noble/curves/abstract/edwards.js', 'text/javascript'],
  ]) {
    const res = await fetch(base + path);
    assert.equal(res.status, 200, path);
    assert.ok(res.headers.get('content-type')?.startsWith(type), `${path}: ${res.headers.get('content-type')}`);
    await res.arrayBuffer();
  }
});

/** A GET with a chosen Host header, which fetch() won't send. */
async function onHost(host: string, path: string): Promise<{ status: number; location: string | undefined; body: string }> {
  const { request } = await import('node:http');
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = request({ hostname, port, path, method: 'GET', headers: { host, accept: 'text/html' } }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, location: res.headers.location, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('the app has its own host once it is set; the site’s pages stay on the canonical one', async () => {
  process.env.PAPPUS_CANONICAL_HOST = 'pappus.dev';
  assert.equal((await onHost('pappus.dev', '/app')).status, 200, 'without an app host, /app serves the app');
  process.env.PAPPUS_APP_HOST = 'app.pappus.dev';
  try {
    const app = await onHost('app.pappus.dev', '/');
    assert.equal(app.status, 200);
    assert.match(app.body, /<nav class="rail-nav" aria-label="App">/);
    assert.equal((await onHost('app.pappus.dev', '/assets/app.js')).status, 200);
    assert.equal((await onHost('app.pappus.dev', '/assets/hedge.js')).status, 200);
    assert.equal((await onHost('app.pappus.dev', '/assets/swap.js')).status, 200);
    assert.equal((await onHost('app.pappus.dev', '/health')).status, 200, 'the API answers on the app host');

    const docs = await onHost('app.pappus.dev', '/docs?x=1');
    assert.equal(docs.status, 301);
    assert.equal(docs.location, 'https://pappus.dev/docs?x=1');

    const site = await onHost('pappus.dev', '/');
    assert.equal(site.status, 200);
    assert.doesNotMatch(site.body, /class="rail-nav"/);
    const moved = await onHost('pappus.dev', '/app');
    assert.equal(moved.status, 301);
    assert.equal(moved.location, 'https://app.pappus.dev/');

    const railway = await onHost('pappus-production.up.railway.app', '/docs');
    assert.equal(railway.location, 'https://pappus.dev/docs');
  } finally {
    delete process.env.PAPPUS_CANONICAL_HOST;
    delete process.env.PAPPUS_APP_HOST;
  }
  assert.equal((await fetch(`${base}/app`)).status, 200, 'locally, /app serves the app');
});

test('serves MetaMask’s Stellar adapter as browser modules, its client import pointed at /vendor', async () => {
  const res = await fetch(base + '/vendor/@metamask/connect-stellar/dist/adapter.mjs');
  assert.equal(res.status, 200);
  assert.ok(res.headers.get('content-type')?.startsWith('text/javascript'));
  const js = await res.text();
  assert.match(js, /export class MetaMaskStellarAdapter/);
  assert.ok(js.includes('"/vendor/@metamask/multichain-api-client/dist/index.mjs"'), 'the bare import is rewritten');
  assert.ok(!js.includes('from "@metamask/multichain-api-client"'));
  assert.ok(!js.includes('sourceMappingURL'));
  const client = await fetch(base + '/vendor/@metamask/multichain-api-client/dist/transports/windowPostMessageTransport.mjs');
  assert.equal(client.status, 200);
  await client.arrayBuffer();
});

test('static serving refuses anything outside its folders', async () => {
  for (const path of [
    '/assets/../../.env',
    '/assets/%2e%2e/%2e%2e/.env',
    '/assets/..%2f..%2f.env',
    '/assets/%2e%2e%5c%2e%2e%5c.env',
    '/vendor/@noble/post-quantum/package.json',
    '/vendor/@noble/../../package.json',
    '/vendor/@stellar/stellar-sdk/lib/index.js',
    '/vendor/@metamask/connect-stellar/package.json',
    '/vendor/@metamask/connect-stellar/dist/adapter.cjs',
    '/vendor/@metamask/connect-stellar/dist/adapter.mjs.map',
    '/vendor/@metamask/connect-stellar/src/adapter.mjs',
    '/vendor/@metamask/../@stellar/stellar-sdk/package.json',
    '/vendor/@metamask/other-package/dist/index.mjs',
    '/.env',
    '/package.json',
  ]) {
    assert.equal(await rawStatus(path), 404, path);
  }
});

test('relayer-paid endpoints are limited per client, with a retry-after header', async () => {
  // Without a relayer the faucet fails fast, which is enough to count requests.
  const statuses: number[] = [];
  let last: Response | null = null;
  for (let i = 0; i < 6; i++) {
    last = await post('/v1/faucet', { network: 'testnet', account: 'C' });
    statuses.push(last.status);
    if (i < 5) await last.arrayBuffer();
  }
  assert.ok(statuses.slice(0, 5).every((s) => s !== 429), statuses.join(','));
  assert.equal(statuses[5], 429);
  assert.ok(Number(last!.headers.get('retry-after')) > 0);
  assert.equal(((await last!.json()) as { error: { code: string } }).error.code, 'RATE_LIMITED');
});

test('stellar.toml is served for explorers', async () => {
  const res = await fetch(`${base}/.well-known/stellar.toml`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.match(await res.text(), /NETWORK_PASSPHRASE="Test SDF Network ; September 2015"/);
});

test('every API response carries a request id, and errors repeat it', async () => {
  const res = await post('/v1/quotes', { from: 'USDC', to: 'USDC', amount: '1' });
  const id = res.headers.get('x-request-id') ?? '';
  assert.match(id, /^req_[\w-]{12}$/);
  const body = (await res.json()) as { error: { requestId: string; docs: string } };
  assert.equal(body.error.requestId, id);
  assert.equal(body.error.docs, 'https://pappus.dev/docs#ref-errors');
  assert.match((await fetch(`${base}/v1`)).headers.get('access-control-expose-headers') ?? '', /x-request-id/);
});

test('an Idempotency-Key replays the first response and refuses a different body', async () => {
  const send = (body: unknown, key: string) =>
    fetch(`${base}/v1/quotes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': key },
      body: JSON.stringify(body),
    });
  const key = `test-${Date.now()}`;
  const first = await send({ from: 'USDC', to: 'USDC', amount: '1' }, key);
  const firstBody = (await first.json()) as { error: { requestId: string } };
  const again = await send({ from: 'USDC', to: 'USDC', amount: '1' }, key);
  assert.equal(again.headers.get('idempotent-replayed'), 'true');
  assert.equal(((await again.json()) as { error: { requestId: string } }).error.requestId, firstBody.error.requestId);

  const other = await send({ from: 'USDC', to: 'EURC', amount: 'x' }, key);
  assert.equal(other.status, 422);
  assert.equal(((await other.json()) as { error: { code: string } }).error.code, 'IDEMPOTENCY_KEY_REUSED');
});

test('a payment from an unknown or altered quote id is refused before any network call', async () => {
  const res = await post('/v1/payments', { quoteId: 'q1.e30.AAAA', source: 'GB3YACMMNOG3BSSJAMHBKRHVNBOJG3NF443RZPSIODWEIKUDOAZJUV72' });
  assert.equal(res.status, 400);
  assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'INVALID_QUOTE');
});

test('an unreachable Stellar service is a retryable 502, not a 500', () => {
  const log = console.warn;
  const err = console.error;
  console.warn = () => undefined;
  console.error = () => undefined;
  try {
    const timeout = new Error('The operation was aborted due to timeout');
    timeout.name = 'TimeoutError';
    const axios = new Error('fetch failed');
    axios.name = 'AxiosError';
    // Soroban RPC's JSON-RPC errors reach us as the bare object the SDK throws.
    const jsonRpc = { code: -32603, message: 'internal error' };
    for (const error of [new TypeError('fetch failed'), timeout, axios, jsonRpc]) {
      const r = errorResult(error, 'req_test');
      assert.equal(r.status, 502, 'name' in error ? error.name : 'JSON-RPC error');
      assert.equal((r.body as { error: { code: string } }).error.code, 'UPSTREAM_UNAVAILABLE');
      assert.equal(r.headers['retry-after'], '5');
    }
    assert.equal(errorResult(new TypeError('x is not a function'), 'req_test').status, 500, 'a bug stays a bug');
    assert.equal(errorResult({ reason: 'not a JSON-RPC error' }, 'req_test').status, 500);
    const bug = Object.assign(new Error('a bug with a code'), { code: 5 });
    assert.equal(errorResult(bug, 'req_test').status, 500, 'an Error with a numeric code is not an RPC answer');
    assert.equal(errorResult(new PappusError('HORIZON_ERROR', 'Horizon 503', 502), 'req_test').status, 502);
  } finally {
    console.warn = log;
    console.error = err;
  }
});
