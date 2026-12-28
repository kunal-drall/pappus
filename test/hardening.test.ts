// Production hardening: inputs and loads that must not take the service down,
// and races and upstream errors that must not produce a wrong outcome.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { startServer } from '../src/server.ts';
import { RateLimiter, withLock, MAX_QUEUED } from '../src/limits.ts';
import { PappusError } from '../src/errors.ts';
import { anchorMemo, anchorPayment } from '../src/cashout.ts';
import { post } from '../src/webhooks.ts';
import { createServer } from 'node:http';

let base = '';
let port = 0;
let close: () => void = () => {};

before(async () => {
  const server = await startServer(0);
  port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
  close = () => server.close();
});
after(() => close());

/** Sends raw bytes and returns the status line (or '' if the socket closed without one). */
function raw(bytes: string, { hangUp = false } = {}): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(bytes);
      if (hangUp) setTimeout(() => socket.destroy(), 50);
    });
    let data = '';
    socket.on('data', (c) => (data += c));
    socket.on('close', () => resolve(data.split('\r\n')[0] ?? ''));
    socket.on('error', () => resolve(''));
    socket.setTimeout(2000, () => socket.destroy());
  });
}

test('a request target that is not a URL is refused, and the service keeps running', async () => {
  for (const target of ['//', '///', '//@', '//[']) {
    assert.match(await raw(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`), /^HTTP\/1\.1 400/);
  }
  assert.equal((await fetch(`${base}/health`)).status, 200);
});

test('a client that hangs up halfway through an MCP request does not crash the service', async () => {
  await raw('POST /mcp HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 5000\r\n\r\n{"jsonrpc":', { hangUp: true });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await fetch(`${base}/health`)).status, 200);
});

test('a malformed path parameter is a 404, not a server error', async () => {
  const res = await fetch(`${base}/v1/payments/%E0`, { headers: { authorization: 'Bearer sk_test_x' } });
  assert.equal(res.status, 404);
  assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'NOT_FOUND');
});

test('a rate limiter stays fast and bounded under a flood of new clients', () => {
  const limiter = new RateLimiter(10, 3_600_000);
  const started = performance.now();
  for (let i = 0; i < 150_000; i++) limiter.take(`client-${i}`, 1_000 + i);
  const ms = performance.now() - started;
  assert.ok(ms < 3_000, `150k new clients took ${Math.round(ms)} ms`);
  assert.ok((limiter as unknown as { hits: Map<string, unknown> }).hits.size <= 100_000);
  // A client still in its window keeps its count.
  for (let i = 0; i < 10; i++) limiter.take('steady', 200_000);
  assert.throws(() => limiter.take('steady', 200_001), /limit of 10/);
});

test('a lock queue that is full answers BUSY instead of growing', async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const queued = Array.from({ length: MAX_QUEUED }, () => withLock('test-busy', () => gate));
  await assert.rejects(withLock('test-busy', async () => 1), (e: unknown) => e instanceof PappusError && e.code === 'BUSY' && e.status === 503);
  release();
  await Promise.all(queued);
  assert.equal(await withLock('test-busy', async () => 'free again'), 'free again');
});

test('an anchor’s payment instructions are checked before anything is built', () => {
  const ok = { destination: 'GAHK7EEG2WWHVKDNT4CEQFZGKF2LGDSW2IVM4S5DP42RBW3K6BTODB4A', amount: '25', memo: '12345', memoType: 'id' };
  assert.equal(anchorPayment({ amount: '25' }, ok).amount, 250_000_000n);
  const refused = (row: { amount: string | null }, p: typeof ok) => assert.throws(() => anchorPayment(row, p), (e: unknown) => e instanceof PappusError && e.code === 'ANCHOR_REFUSED');
  refused({ amount: '25' }, { ...ok, amount: '26' }); // more than the cash-out was started with
  refused({ amount: null }, { ...ok, destination: 'not-an-account' });
  refused({ amount: null }, { ...ok, amount: '1e-7' });
  refused({ amount: null }, { ...ok, amount: '0' });
  assert.throws(() => anchorMemo('id', '18446744073709551616'), /not a valid id/);
  assert.throws(() => anchorMemo('text', 'x'.repeat(29)), /longer than 28 bytes/);
  assert.throws(() => anchorMemo('hash', Buffer.alloc(31).toString('base64')), /32-byte hash/);
  assert.equal(anchorMemo('text', 'ok')?.value, 'ok');
});

test('a webhook endpoint that answers one byte at a time is cut off at the deadline', async () => {
  const slow = createServer((_req, res) => {
    res.writeHead(200);
    const drip = setInterval(() => res.write('.'), 200);
    res.on('close', () => clearInterval(drip));
  });
  await new Promise<void>((r) => slow.listen(0, '127.0.0.1', () => r()));
  process.env.PAPPUS_WEBHOOK_ALLOW_PRIVATE = '1';
  try {
    const url = `http://127.0.0.1:${(slow.address() as AddressInfo).port}/hook`;
    const started = Date.now();
    const outcome = await post(url, '{}', {});
    assert.ok(Date.now() - started < 12_000, 'the whole exchange is bounded');
    assert.notEqual(outcome.error, null);
  } finally {
    delete process.env.PAPPUS_WEBHOOK_ALLOW_PRIVATE;
    slow.closeAllConnections();
    slow.close();
  }
});
