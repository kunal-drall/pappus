// Abuse limits for a public deployment: the relayer and the simulator spend testnet
// funds on behalf of whoever calls, so those endpoints are limited per client.

import type { IncomingMessage } from 'node:http';
import { PappusError } from './errors.ts';

/** Fixed-window counter per key. In memory: limits reset when the process restarts. */
/** Most clients one limiter remembers; past it the oldest windows are dropped. */
const MAX_TRACKED = 100_000;

export class RateLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();
  private lastSweep = 0;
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
      this.hits.delete(key); // re-inserted at the end, so the Map stays ordered by window start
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

  // Entries are ordered by window start, so expired ones are at the front: the
  // sweep stops at the first live entry, and runs at most once a minute. Past
  // MAX_TRACKED the oldest windows go too, so memory stays bounded under a flood.
  private sweep(now: number) {
    const full = this.hits.size > MAX_TRACKED;
    if (now - this.lastSweep < 60_000 && !full) return;
    this.lastSweep = now;
    // When full, drop a tenth at once, so eviction is rare rather than once per new client.
    const keep = full ? Math.floor(MAX_TRACKED * 0.9) : MAX_TRACKED;
    for (const [key, entry] of this.hits) {
      if (now < entry.resetAt && this.hits.size <= keep) break;
      this.hits.delete(key);
    }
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
const depth = new Map<string, number>();
/** Tasks that may wait for one lock; past this a caller is told to retry instead of queueing. */
export const MAX_QUEUED = 40;

/**
 * Runs `task` after every earlier task with the same key has settled. Used for
 * accounts that sign transactions, so concurrent requests don't reuse a sequence number.
 * The queue is bounded: a flood gets 503 BUSY rather than making everyone else wait.
 */
export function withLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const waiting = depth.get(key) ?? 0;
  if (waiting >= MAX_QUEUED) {
    return Promise.reject(new PappusError('BUSY', 'the service is handling many requests that sign with the same account; retry in a few seconds', 503, { retryAfterSec: 5 }));
  }
  depth.set(key, waiting + 1);
  const previous = queues.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.catch(() => undefined);
  queues.set(key, tail);
  void tail.then(() => {
    const left = (depth.get(key) ?? 1) - 1;
    if (left > 0) depth.set(key, left);
    else depth.delete(key);
    if (queues.get(key) === tail) queues.delete(key);
  });
  return run;
}
