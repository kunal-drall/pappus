import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { RateLimiter, clientKey, withLock } from '../src/limits.ts';
import { PappusError } from '../src/errors.ts';

test('rate limiter allows the limit per window, then refuses with a retry time', () => {
  const limiter = new RateLimiter(2, 60_000);
  limiter.take('a', 0);
  limiter.take('a', 1_000);
  assert.throws(
    () => limiter.take('a', 2_000),
    (e: unknown) => e instanceof PappusError && e.code === 'RATE_LIMITED' && e.status === 429 && (e.details as { retryAfterSec: number }).retryAfterSec === 58,
  );
  limiter.take('b', 2_000); // other clients are unaffected
  limiter.take('a', 60_000); // a new window starts
});

const fakeReq = (headers: Record<string, string>, remote = '10.0.0.1') =>
  ({ headers, socket: { remoteAddress: remote } }) as unknown as IncomingMessage;

test('client key uses the socket address unless a proxy is trusted, then the X-Real-IP it sets', () => {
  assert.equal(clientKey(fakeReq({ 'x-real-ip': '198.51.100.4' }), false), '10.0.0.1');
  assert.equal(clientKey(fakeReq({ 'x-real-ip': '198.51.100.4', 'x-forwarded-for': '198.51.100.4, 203.0.113.7' }), true), '198.51.100.4');
  assert.equal(clientKey(fakeReq({ 'x-forwarded-for': '6.6.6.6' }), true), '10.0.0.1');
});

test('withLock runs tasks with the same key one at a time, in order, even when one fails', async () => {
  const order: string[] = [];
  const slow = (name: string, ms: number, fail = false) => async () => {
    order.push(`start ${name}`);
    await new Promise((r) => setTimeout(r, ms));
    order.push(`end ${name}`);
    if (fail) throw new Error(name);
    return name;
  };
  const results = await Promise.allSettled([withLock('k', slow('a', 30, true)), withLock('k', slow('b', 5)), withLock('other', slow('c', 1))]);
  assert.deepEqual(results.map((r) => r.status), ['rejected', 'fulfilled', 'fulfilled']);
  assert.ok(order.indexOf('end a') < order.indexOf('start b'), order.join(', '));
  assert.ok(order.indexOf('start c') < order.indexOf('end a'), 'different keys run concurrently');
});
