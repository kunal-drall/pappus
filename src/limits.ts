// Abuse limits for a public deployment: the relayer and the simulator spend testnet
// funds on behalf of whoever calls, so those endpoints are limited per client.

import type { IncomingMessage } from 'node:http';
import { PappusError } from './errors.ts';

/** Fixed-window counter per key. In memory: limits reset when the process restarts. */
export class RateLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();
  readonly limit: number;
  readonly windowMs: number;

  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  /** Counts one hit for `key`; throws RATE_LIMITED once the window's limit (or `limit`, if given) is used. */
  take(key: string, now = Date.now(), limit = this.limit): void {
    let entry = this.hits.get(key);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + this.windowMs };
      this.hits.set(key, entry);
      if (this.hits.size > 10_000) this.sweep(now);
    }
    if (entry.count >= limit) {
      const retryAfterSec = Math.ceil((entry.resetAt - now) / 1000);
      throw new PappusError('RATE_LIMITED', `limit of ${limit} per ${Math.round(this.windowMs / 60_000)} min reached; retry in ${retryAfterSec} s`, 429, {
        retryAfterSec,
      });
    }
    entry.count += 1;
  }

  private sweep(now: number) {
    for (const [key, entry] of this.hits) if (now >= entry.resetAt) this.hits.delete(key);
  }
}

/**
 * Identifies the client for rate limits. Behind a proxy that sets X-Real-IP from the connection and
 * drops any value the client sent (Railway does, which PAPPUS_TRUST_PROXY=1 assumes), that header
 * is the client. X-Forwarded-For is not used: on Railway its last entry is a proxy, not the client.
 */
export function clientKey(req: IncomingMessage, trustProxy = process.env.PAPPUS_TRUST_PROXY === '1'): string {
  if (trustProxy) {
    const header = req.headers['x-real-ip'];
    const value = (Array.isArray(header) ? header[0] : header)?.trim();
    if (value) return value;
  }
  return req.socket.remoteAddress ?? 'unknown';
}

const queues = new Map<string, Promise<unknown>>();

/**
 * Runs `task` after every earlier task with the same key has settled. Used for
 * accounts that sign transactions, so concurrent requests don't reuse a sequence number.
 */
export function withLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.catch(() => undefined);
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return run;
}
