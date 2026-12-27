import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { PappusError } from './errors.ts';

/**
 * Server-side secrets for signing quote ids and API keys. They are derived from
 * PAPPUS_RELAYER_SECRET so a deployment needs one secret; without it (tests,
 * local runs) each process makes a random one, so ids only verify on the
 * process that issued them.
 */
const fallback = randomBytes(32);

export function derivedSecret(label: string, secret = process.env.PAPPUS_RELAYER_SECRET?.trim()): Buffer {
  const seed = secret ? Keypair.fromSecret(secret).rawSecretKey() : fallback;
  return createHash('sha256').update(`pappus-${label}-v1:`).update(seed).digest();
}

const b64 = (value: Buffer | string) => Buffer.from(value).toString('base64url');

function mac(label: string, data: string): Buffer {
  return createHmac('sha256', derivedSecret(label)).update(data).digest().subarray(0, 18);
}

/** `<prefix>.<payload>.<mac>`: an opaque, tamper-evident token that needs no database. */
export function signToken(label: string, prefix: string, payload: Record<string, unknown>): string {
  const body = b64(JSON.stringify(payload));
  return `${prefix}.${body}.${b64(mac(label, `${prefix}.${body}`))}`;
}

/** The payload of a token this server signed, or null if it was altered or is malformed. */
export function readToken(label: string, prefix: string, token: unknown): Record<string, unknown> | null {
  if (typeof token !== 'string') return null;
  const parts = token.trim().split('.');
  if (parts.length !== 3 || parts[0] !== prefix) return null;
  const expected = mac(label, `${parts[0]}.${parts[1]}`);
  const given = Buffer.from(parts[2], 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const value: unknown = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// --- Quote ids ---------------------------------------------------------------

/** How long a quote's floor stays locked for building a payment. */
export const QUOTE_TTL_SEC = 60;

export interface LockedQuote {
  network: string;
  from: string;
  to: string;
  /** Gross amount, stroops. */
  amountIn: bigint;
  feeBps: number;
  toleranceBps: number;
  /** The floor locked by the quote, stroops of `to`. */
  minOut: bigint;
  /** Unix seconds. */
  expiresAt: number;
}

export function signQuote(q: LockedQuote): string {
  return signToken('quote', 'q1', {
    n: q.network,
    f: q.from,
    t: q.to,
    a: q.amountIn.toString(),
    fb: q.feeBps,
    tb: q.toleranceBps,
    m: q.minOut.toString(),
    e: q.expiresAt,
  });
}

/** Verify a quote id and check it hasn't expired. */
export function readQuote(id: unknown, now = Math.floor(Date.now() / 1000)): LockedQuote {
  const p = readToken('quote', 'q1', id);
  if (!p) throw new PappusError('INVALID_QUOTE', 'quoteId was not issued by this server or has been altered');
  const quote: LockedQuote = {
    network: String(p.n),
    from: String(p.f),
    to: String(p.t),
    amountIn: BigInt(String(p.a)),
    feeBps: Number(p.fb),
    toleranceBps: Number(p.tb),
    minOut: BigInt(String(p.m)),
    expiresAt: Number(p.e),
  };
  if (now > quote.expiresAt) {
    throw new PappusError(
      'QUOTE_EXPIRED',
      `the quote expired at ${new Date(quote.expiresAt * 1000).toISOString()}; request a new quote`,
      409,
    );
  }
  return quote;
}
