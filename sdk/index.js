/**
 * Pappus SDK for JavaScript and TypeScript.
 *
 * One zero-dependency ES module that runs unchanged in browsers, Node 18+, Deno and Bun.
 * It needs only the global fetch. Types live in index.d.ts next to this file.
 *
 *   import { Pappus } from '@pappus/sdk';
 *   const pappus = new Pappus({ network: 'testnet' });
 *   const quote = await pappus.quotes.create({ from: 'USDC', to: 'EURC', amount: '100.00' });
 *
 * Money is a decimal string at the API edge. Use toUnits() and fromUnits() to do
 * arithmetic in bigint; never in JS numbers.
 *
 * @module
 */

/** SDK version, sent as `x-pappus-client: pappus-sdk-js/<version>`. */
export const VERSION = '0.1.0';

const DEFAULT_BASE_URL = 'https://pappus.dev';
const ERRORS_DOCS = 'https://pappus.dev/docs#ref-errors';
const CLIENT_HEADER = `pappus-sdk-js/${VERSION}`;
/** The SDK never waits longer than this between retries; a longer retry-after is returned to the caller. */
const MAX_RETRY_WAIT_MS = 30_000;
const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 8_000;
const DEFAULT_WAIT_TIMEOUT_MS = 60_000;
const DEFAULT_WAIT_INTERVAL_MS = 2_000;
/** After a transaction's time bound has passed, it can no longer land; pay() stops looking a little later. */
const EXPIRY_GRACE_MS = 15_000;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * Every failure the SDK reports. Errors from the API carry its stable `code`, the HTTP
 * `status` and the `requestId` to quote to support. Errors raised in the SDK itself
 * (network failures, timeouts, a signer that refused) have `status` 0.
 */
export class PappusError extends Error {
  /**
   * @param {string} code Stable error code, e.g. "NO_SAFE_ROUTE".
   * @param {string} message
   * @param {{ status?: number, requestId?: string | null, docs?: string | null, details?: unknown, cause?: unknown }} [options]
   */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'PappusError';
    /** @type {string} */
    this.code = code;
    /** @type {number} HTTP status, or 0 when the error happened before or without a response. */
    this.status = options.status ?? 0;
    /** @type {string | null} */
    this.requestId = options.requestId ?? null;
    /** @type {string} */
    this.docs = options.docs ?? ERRORS_DOCS;
    /** @type {unknown} */
    this.details = options.details ?? null;
  }
}

// ---------------------------------------------------------------------------
// Money: decimal strings <-> bigint subunits (same rules as the API)
// ---------------------------------------------------------------------------

/** @param {unknown} decimals */
function checkDecimals(decimals) {
  if (!Number.isInteger(decimals) || /** @type {number} */ (decimals) < 0 || /** @type {number} */ (decimals) > 255) {
    throw new PappusError('INVALID_ARGUMENT', 'decimals must be an integer from 0 to 255');
  }
}

/**
 * Convert a decimal string to integer subunits: toUnits("100.50") === 1005000000n.
 * Rejects numbers, signs, exponents, more decimal places than `decimals`, and zero
 * (unless `allowZero`). Stellar assets use 7 decimals.
 *
 * @param {string} value
 * @param {number} [decimals=7]
 * @param {{ allowZero?: boolean }} [options]
 * @returns {bigint}
 */
export function toUnits(value, decimals = 7, options = {}) {
  checkDecimals(decimals);
  if (typeof value !== 'string' || !/^\d+(\.\d+)?$/.test(value.trim())) {
    throw new PappusError('INVALID_AMOUNT', 'amount must be a positive decimal string, e.g. "100.50"');
  }
  const [whole, fraction = ''] = value.trim().split('.');
  if (fraction.length > decimals) {
    throw new PappusError('INVALID_AMOUNT', `amount has more than ${decimals} decimal places`);
  }
  const units = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, '0') || '0');
  if (units <= 0n && !options.allowZero) throw new PappusError('INVALID_AMOUNT', 'amount must be greater than zero');
  return units;
}

/**
 * Convert integer subunits to a fixed-precision decimal string: fromUnits(1005000000n) === "100.5000000".
 *
 * @param {bigint} units
 * @param {number} [decimals=7]
 * @returns {string}
 */
export function fromUnits(units, decimals = 7) {
  if (typeof units !== 'bigint') throw new PappusError('INVALID_AMOUNT', 'units must be a bigint');
  checkDecimals(decimals);
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  const fraction = (abs % scale).toString().padStart(decimals, '0');
  return `${negative ? '-' : ''}${whole}${decimals > 0 ? `.${fraction}` : ''}`;
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/** @param {unknown} value */
const isNetwork = (value) => value === 'testnet' || value === 'mainnet';

/** @param {unknown} error */
const messageOf = (error) => {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && 'message' in error) return String(/** @type {{ message: unknown }} */ (error).message);
  return String(error);
};

/** A v4 UUID, from crypto.randomUUID when the runtime has it. */
function newIdempotencyKey() {
  const c = /** @type {{ randomUUID?: () => string, getRandomValues?: (a: Uint8Array) => Uint8Array } | undefined} */ (
    /** @type {any} */ (globalThis).crypto
  );
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * @param {AbortSignal[]} signals
 * @returns {AbortSignal}
 */
function anySignal(signals) {
  if (signals.length === 1) return signals[0];
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(signals);
  const controller = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

/** Full-jitter exponential backoff: attempt 0 -> 250-500 ms, 1 -> 500-1000 ms, ... capped at 8 s. */
/** @param {number} attempt */
function backoff(attempt) {
  const ceiling = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** attempt);
  return Math.round(ceiling / 2 + Math.random() * (ceiling / 2));
}

/**
 * How long the server asked us to wait, in ms: the retry-after header (seconds or an
 * HTTP date), else details.retryAfterSec from the error body.
 *
 * @param {string | null} header
 * @param {unknown} details
 * @returns {number | null}
 */
function retryAfterMs(header, details) {
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const date = Date.parse(header);
    if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  }
  const fromBody = /** @type {{ retryAfterSec?: unknown } | null} */ (details)?.retryAfterSec;
  return typeof fromBody === 'number' && Number.isFinite(fromBody) ? Math.max(0, fromBody * 1000) : null;
}

/** @param {string} text */
function parseJson(text) {
  try {
    return /** @type {unknown} */ (JSON.parse(text));
  } catch {
    return undefined;
  }
}

/**
 * @param {string} baseUrl
 * @param {string} path
 * @param {Record<string, unknown> | undefined} query
 */
function buildUrl(baseUrl, path, query) {
  let url = baseUrl + (path.startsWith('/') ? path : `/${path}`);
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== null) params.set(key, String(value));
  }
  const search = params.toString();
  if (search) url += (url.includes('?') ? '&' : '?') + search;
  return url;
}

/**
 * One path segment, URL-encoded.
 * @param {unknown} value
 * @param {string} name
 */
function segment(value, name) {
  if (typeof value !== 'string' || value.length === 0) throw new PappusError('INVALID_ARGUMENT', `${name} must be a non-empty string`);
  return encodeURIComponent(value);
}

/**
 * The API's error envelope as a PappusError.
 *
 * @param {number} status
 * @param {{ get(name: string): string | null }} headers
 * @param {unknown} data
 * @param {string} text
 */
function errorFromResponse(status, headers, data, text) {
  const headerId = headers.get('x-request-id');
  const envelope = data && typeof data === 'object' ? /** @type {{ error?: unknown }} */ (data).error : undefined;
  if (envelope && typeof envelope === 'object' && typeof (/** @type {{ code?: unknown }} */ (envelope).code) === 'string') {
    const e = /** @type {{ code: string, message?: unknown, details?: unknown, requestId?: unknown, docs?: unknown }} */ (envelope);
    return new PappusError(e.code, typeof e.message === 'string' ? e.message : e.code, {
      status,
      // On an idempotent replay the body names the original request; prefer it.
      requestId: typeof e.requestId === 'string' ? e.requestId : headerId,
      docs: typeof e.docs === 'string' ? e.docs : ERRORS_DOCS,
      details: e.details ?? null,
    });
  }
  return new PappusError('UNEXPECTED_RESPONSE', `HTTP ${status} without a Pappus error body`, {
    status,
    requestId: headerId,
    details: { body: text.slice(0, 500) },
  });
}

/**
 * Attach response metadata as a non-enumerable `lastResponse`, so it doesn't show up
 * in JSON.stringify or deep equality.
 *
 * @template T
 * @param {T} value
 * @param {import('./index.js').ResponseInfo} info
 * @returns {T}
 */
function withResponse(value, info) {
  if (value && typeof value === 'object' && Object.isExtensible(value)) {
    Object.defineProperty(value, 'lastResponse', { value: info, enumerable: false, configurable: true });
  }
  return value;
}

/**
 * The signed XDR from a signer, accepting the SEP-43 shape of Stellar Wallets Kit, Varial and MetaMask's Stellar adapter
 * `{ signedTxXdr }` or a plain base64 string.
 *
 * @param {import('./index.js').Signer} signer
 * @param {string} xdr
 * @param {{ networkPassphrase: string, address: string }} options
 * @returns {Promise<string>}
 */
async function signWith(signer, xdr, options) {
  let result;
  try {
    result = await signer.signTransaction(xdr, options);
  } catch (error) {
    if (error instanceof PappusError) throw error;
    throw new PappusError('SIGNER_ERROR', `the signer did not sign: ${messageOf(error)}`, { cause: error });
  }
  if (typeof result === 'string' && result.length > 0) return result;
  if (result && typeof result === 'object') {
    // SEP-43 wallets (Varial, MetaMask's adapter) report refusals as { error } instead of throwing.
    if (result.error) throw new PappusError('SIGNER_ERROR', `the signer did not sign: ${messageOf(result.error)}`, { details: { error: result.error } });
    if (typeof result.signedTxXdr === 'string' && result.signedTxXdr.length > 0) return result.signedTxXdr;
  }
  throw new PappusError('SIGNER_ERROR', 'signTransaction must return { signedTxXdr } or a base64 XDR string');
}

/**
 * @param {import('./index.js').Signer} signer
 * @returns {Promise<string>}
 */
async function addressOf(signer) {
  if (typeof signer.getAddress !== 'function') {
    throw new PappusError('INVALID_ARGUMENT', 'pass source, or a signer with getAddress()');
  }
  let result;
  try {
    result = await signer.getAddress();
  } catch (error) {
    if (error instanceof PappusError) throw error;
    throw new PappusError('SIGNER_ERROR', `the signer did not give an address: ${messageOf(error)}`, { cause: error });
  }
  if (typeof result === 'string' && result) return result;
  if (result && typeof result === 'object') {
    if (result.error) throw new PappusError('SIGNER_ERROR', `the signer did not give an address: ${messageOf(result.error)}`, { details: { error: result.error } });
    if (typeof result.address === 'string' && result.address) return result.address;
  }
  throw new PappusError('SIGNER_ERROR', 'getAddress must return { address } or an address string');
}

/**
 * True when a failed submit may still have reached the network, so the transaction
 * could land: no response, a server error, or a refusal without result codes
 * (Horizon timed out rather than rejecting).
 *
 * @param {unknown} error
 */
function outcomeUnknown(error) {
  if (!(error instanceof PappusError)) return false;
  if (error.status === 0 || error.status >= 500) return true;
  const details = /** @type {{ resultCodes?: unknown } | null} */ (error.details);
  return error.code === 'TRANSACTION_FAILED' && (details?.resultCodes ?? null) === null;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

/**
 * A Pappus API client.
 *
 *   const pappus = new Pappus({ network: 'testnet' });
 */
// --- Webhooks ---------------------------------------------------------------------------

/** The header that carries a delivery's signature. */
export const WEBHOOK_SIGNATURE_HEADER = 'Pappus-Signature';

/** Event types Pappus sends today. More may be added: ignore types you don't handle. */
export const WEBHOOK_EVENT_TYPES = Object.freeze([
  'payment.succeeded',
  'payment.failed',
  'payment.expired',
  'transfer.succeeded',
  'account.created',
  'account.owner_rotated',
  'agent.added',
  'agent.removed',
  'agent.revoked_all',
  'account.swaps_set',
  'swap.succeeded',
  'agent.refused',
  'grant.approved',
  'grant.expired',
  'deposit.completed',
  'cashout.awaiting_payment',
  'cashout.completed',
  'cashout.failed',
]);

const encoder = new TextEncoder();

/** @returns {Promise<SubtleCrypto>} */
async function subtle() {
  if (globalThis.crypto?.subtle) return globalThis.crypto.subtle;
  // Node 18 keeps WebCrypto off the global object.
  const nodeCrypto = await import('node:crypto');
  return /** @type {any} */ (nodeCrypto.webcrypto).subtle;
}

/** @param {Uint8Array} a @param {Uint8Array} b */
function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** @param {string} hex */
function hexBytes(hex) {
  if (!/^[0-9a-f]{64}$/i.test(hex)) return null;
  return Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16));
}

/**
 * Check a webhook delivery and return its event. Works in Node 18+, Deno, Bun, Cloudflare
 * Workers and browsers. Pass the raw request body exactly as received: a parsed and
 * re-serialised object will not match.
 *
 *   const event = await verifyWebhook(rawBody, req.headers['pappus-signature'], process.env.PAPPUS_WEBHOOK_SECRET);
 *
 * Throws a PappusError with code INVALID_WEBHOOK_SIGNATURE when the header is missing or
 * malformed, no signature matches, or the timestamp is more than `toleranceSec` from now
 * (default 300; pass null to skip that check).
 *
 * @param {string | Uint8Array | ArrayBuffer} payload
 * @param {string | null | undefined} header
 * @param {string} secret The endpoint's whsec_ secret
 * @param {{ toleranceSec?: number | null, now?: number }} [options]
 * @returns {Promise<import('./index.js').WebhookEvent>}
 */
export async function verifyWebhook(payload, header, secret, options = {}) {
  const fail = (/** @type {string} */ message) => new PappusError('INVALID_WEBHOOK_SIGNATURE', message);
  if (typeof secret !== 'string' || !secret) throw new PappusError('INVALID_ARGUMENT', 'verifyWebhook needs the endpoint secret');
  if (typeof header !== 'string' || !header) throw fail(`the ${WEBHOOK_SIGNATURE_HEADER} header is missing`);
  const body = typeof payload === 'string' ? payload : new TextDecoder().decode(payload);

  let timestamp = NaN;
  /** @type {Uint8Array[]} */
  const signatures = [];
  for (const part of header.split(',')) {
    const [key, value = ''] = part.trim().split('=', 2);
    if (key === 't') timestamp = /^\d+$/.test(value) ? Number(value) : NaN;
    else if (key === 'v1') {
      const bytes = hexBytes(value);
      if (bytes) signatures.push(bytes);
    }
  }
  if (!Number.isFinite(timestamp) || !signatures.length) throw fail(`the ${WEBHOOK_SIGNATURE_HEADER} header is malformed`);

  const tolerance = options.toleranceSec === undefined ? 300 : options.toleranceSec;
  if (tolerance !== null) {
    const now = Math.floor((options.now ?? Date.now()) / 1000);
    if (Math.abs(now - timestamp) > tolerance) throw fail(`the signature is ${Math.abs(now - timestamp)} s old, more than the ${tolerance} s allowed`);
  }

  const crypto = await subtle();
  const key = await crypto.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const expected = new Uint8Array(await crypto.sign('HMAC', key, encoder.encode(`${timestamp}.${body}`)));
  if (!signatures.some((s) => sameBytes(s, expected))) throw fail('no signature matches this secret and body');

  try {
    return JSON.parse(body);
  } catch {
    throw fail('the body is not JSON');
  }
}

export class Pappus {
  /** @type {string | null} */
  #apiKey;
  /** @type {import('./index.js').FetchLike} */
  #fetch;
  /** @type {Record<string, string>} */
  #headers;
  /** @type {(ms: number, signal?: AbortSignal) => Promise<void>} */
  #sleep;

  /** @param {import('./index.js').PappusOptions} [options] */
  constructor(options = {}) {
    // A live key means mainnet and a test key testnet, unless you say otherwise; saying
    // the opposite of the key is refused here rather than by every request.
    const keyMode = /^(?:sk|pk)_(live|test)_/.exec(options.apiKey ?? '')?.[1];
    const network = options.network ?? (keyMode === 'live' ? 'mainnet' : 'testnet');
    if (!isNetwork(network)) throw new PappusError('INVALID_NETWORK', 'network must be "testnet" or "mainnet"');
    if (keyMode && (keyMode === 'live') !== (network === 'mainnet')) {
      throw new PappusError('KEY_MODE_MISMATCH', `a ${keyMode} key works on ${keyMode === 'live' ? 'mainnet' : 'testnet'}, not ${network}`);
    }
    const maxRetries = options.maxRetries ?? 2;
    if (!Number.isInteger(maxRetries) || maxRetries < 0) throw new PappusError('INVALID_ARGUMENT', 'maxRetries must be a non-negative integer');
    const timeoutMs = options.timeoutMs ?? 20_000;
    if (typeof timeoutMs !== 'number' || !(timeoutMs > 0)) throw new PappusError('INVALID_ARGUMENT', 'timeoutMs must be a positive number');
    if (!options.fetch && typeof globalThis.fetch !== 'function') {
      throw new PappusError('INVALID_ARGUMENT', 'this runtime has no global fetch; pass options.fetch');
    }

    /** Default network for calls that take one. @type {import('./index.js').NetworkName} */
    this.network = network;
    /** @type {string} */
    this.baseUrl = String(options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    /** @type {number} */
    this.maxRetries = maxRetries;
    /** @type {number} */
    this.timeoutMs = timeoutMs;
    this.#apiKey = options.apiKey ?? null;
    // Called through a wrapper: browsers throw "Illegal invocation" if fetch loses its `this`.
    this.#fetch = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
    this.#headers = { ...options.headers };
    this.#sleep = options._sleep ?? sleep;

    /** @param {string} path @param {unknown} body @param {import('./index.js').RequestOptions} [opts] */
    const post = (path, body, opts) => this.request('POST', path, body, opts);
    /** @param {string} path @param {import('./index.js').LowLevelRequestOptions['query']} query @param {import('./index.js').RequestOptions} [opts] */
    const get = (path, query, opts) => this.request('GET', path, undefined, { ...opts, query });
    /** @template {object} P @param {P | undefined} params @returns {P & { network: string }} */
    const withNetwork = (params) =>
      /** @type {any} */ ({ ...params, network: /** @type {{ network?: string }} */ (params ?? {}).network ?? this.network });
    /** @param {{ network?: string } | undefined} params */
    const networkOf = (params) => params?.network ?? this.network;

    this.quotes = Object.freeze({
      /** Quote a conversion, scored against the oracle reference. A refusal is a quote with verdict != "ok", not an error. */
      create: async (/** @type {any} */ params, /** @type {any} */ opts) => post('/v1/quotes', withNetwork(params), opts),
    });

    this.payments = Object.freeze({
      /** Build an unsigned guarded payment. With quoteId the network comes from the quote. */
      create: async (/** @type {any} */ params, /** @type {any} */ opts) =>
        post('/v1/payments', params?.quoteId === undefined ? withNetwork(params) : params, opts),
      /** Payments built or submitted with this key's mode, newest first. Needs a secret key. */
      list: async (/** @type {any} */ params, /** @type {any} */ opts) =>
        get('/v1/payments', { status: params?.status, limit: params?.limit, starting_after: params?.startingAfter }, opts),
      /** One payment, by transaction hash, with its status and what was delivered. Needs a secret key. */
      retrieve: async (/** @type {string} */ id, /** @type {any} */ opts) => get(`/v1/payments/${segment(id, 'id')}`, {}, opts),
    });

    this.events = Object.freeze({
      /** Events for this key's mode, newest first: the same ones sent to your webhooks. Needs a secret key. */
      list: async (/** @type {any} */ params, /** @type {any} */ opts) =>
        get('/v1/events', { type: params?.type, limit: params?.limit, starting_after: params?.startingAfter }, opts),
      retrieve: async (/** @type {string} */ id, /** @type {any} */ opts) => get(`/v1/events/${segment(id, 'id')}`, {}, opts),
    });

    this.transactions = Object.freeze({
      /** Submit a signed transaction (base64 XDR). */
      submit: async (/** @type {any} */ params, /** @type {any} */ opts) => post('/v1/transactions', withNetwork(params), opts),
      /** A transaction's status. 404 NOT_FOUND until it is in a ledger. */
      retrieve: async (/** @type {string} */ hash, /** @type {any} */ params, /** @type {any} */ opts) =>
        get(`/v1/transactions/${segment(hash, 'hash')}`, { network: networkOf(params) }, opts),
      /** Poll until the transaction is in a ledger, then return it. */
      wait: async (/** @type {string} */ hash, /** @type {any} */ opts) => this.#wait(hash, opts),
    });

    this.pairs = Object.freeze({
      list: async (/** @type {any} */ params, /** @type {any} */ opts) => get('/v1/pairs', { network: networkOf(params) }, opts),
    });

    this.corridors = Object.freeze({
      list: async (/** @type {any} */ params, /** @type {any} */ opts) =>
        get('/v1/corridors', { network: networkOf(params), toleranceBps: params?.toleranceBps }, opts),
    });

    this.pulse = Object.freeze({ get: async (/** @type {any} */ opts) => get('/v1/pulse', {}, opts) });
    this.proof = Object.freeze({ get: async (/** @type {any} */ opts) => get('/v1/proof', {}, opts) });

    this.accounts = Object.freeze({
      create: async (/** @type {any} */ params, /** @type {any} */ opts) => post('/v1/accounts', withNetwork(params), opts),
      retrieve: async (/** @type {string} */ address, /** @type {any} */ params, /** @type {any} */ opts) =>
        get(`/v1/accounts/${segment(address, 'address')}`, { network: networkOf(params) }, opts),
      agents: Object.freeze({
        retrieve: async (/** @type {string} */ address, /** @type {string} */ key, /** @type {any} */ params, /** @type {any} */ opts) =>
          get(`/v1/accounts/${segment(address, 'address')}/agents/${segment(key, 'key')}`, { network: networkOf(params) }, opts),
      }),
      calls: Object.freeze({
        prepare: async (/** @type {string} */ address, /** @type {any} */ params, /** @type {any} */ opts) =>
          post(`/v1/accounts/${segment(address, 'address')}/calls`, withNetwork(params), opts),
        submit: async (/** @type {string} */ address, /** @type {any} */ params, /** @type {any} */ opts) =>
          post(`/v1/accounts/${segment(address, 'address')}/calls/submit`, withNetwork(params), opts),
      }),
    });

    this.deposits = Object.freeze({
      cctp: Object.freeze({
        prepare: async (/** @type {any} */ params, /** @type {any} */ opts) => post('/v1/deposits/cctp', params, opts),
        complete: async (/** @type {any} */ params, /** @type {any} */ opts) => post('/v1/deposits/cctp/complete', params, opts),
      }),
    });

    this.paymentLinks = Object.freeze({
      /** A hosted checkout for a fixed price. Needs a secret key. */
      create: async (/** @type {any} */ params, /** @type {any} */ opts) => post('/v1/payment_links', params, opts),
      /** This key's mode, newest first, with what each link has been paid. Needs a secret key. */
      list: async (/** @type {any} */ params, /** @type {any} */ opts) =>
        get('/v1/payment_links', { limit: params?.limit, starting_after: params?.startingAfter }, opts),
      /** The full link for its own workspace's keys; the checkout view for anyone else. */
      retrieve: async (/** @type {string} */ id, /** @type {any} */ opts) => get(`/v1/payment_links/${segment(id, 'id')}`, {}, opts),
      /** Switch a link off or on, or change its label or description. Needs a secret key. */
      update: async (/** @type {string} */ id, /** @type {any} */ params, /** @type {any} */ opts) =>
        post(`/v1/payment_links/${segment(id, 'id')}`, params ?? {}, opts),
      /** Unsigned XDR paying the link's price for one payer, from any routable coin. */
      pay: async (/** @type {string} */ id, /** @type {any} */ params, /** @type {any} */ opts) =>
        post(`/v1/payment_links/${segment(id, 'id')}/payments`, params, opts),
    });

    this.anchors = Object.freeze({
      /** Anchors that pay out to bank accounts, with the coins and limits each takes now. */
      list: async (/** @type {any} */ params, /** @type {any} */ opts) => get('/v1/anchors', { network: networkOf(params) }, opts),
    });

    this.cashouts = Object.freeze({
      /** The anchor's SEP-10 challenge for the account's wallet to sign. Proves the account; can't move money. */
      challenge: async (/** @type {any} */ params, /** @type {any} */ opts) => post('/v1/cashouts/challenge', withNetwork(params), opts),
      /** Start a withdrawal with the signed challenge. Open the returned url (shown once) for identity and bank details. */
      create: async (/** @type {any} */ params, /** @type {any} */ opts) => post('/v1/cashouts', withNetwork(params), opts),
      /** Where a cash-out stands; payment says what to send once status is awaiting_payment. */
      retrieve: async (/** @type {string} */ id, /** @type {any} */ opts) => get(`/v1/cashouts/${segment(id, 'id')}`, {}, opts),
      /** Cash-outs started with this key's mode, newest first. Needs a secret key. */
      list: async (/** @type {any} */ params, /** @type {any} */ opts) =>
        get('/v1/cashouts', { limit: params?.limit, starting_after: params?.startingAfter }, opts),
      /** Unsigned XDR paying the anchor, with its memo. With from, a guarded conversion into the payout coin comes first. */
      transaction: async (/** @type {string} */ id, /** @type {any} */ params, /** @type {any} */ opts) =>
        post(`/v1/cashouts/${segment(id, 'id')}/transaction`, params ?? {}, opts),
    });

    this.faucet = Object.freeze({
      request: async (/** @type {any} */ params, /** @type {any} */ opts) => post('/v1/faucet', withNetwork(params), opts),
    });

    this.grants = Object.freeze({
      create: async (/** @type {any} */ params, /** @type {any} */ opts) => post('/v1/grants', withNetwork(params), opts),
      retrieve: async (/** @type {string} */ id, /** @type {any} */ opts) => get(`/v1/grants/${segment(id, 'id')}`, {}, opts),
    });

    this.hedges = Object.freeze({
      /** Rate-lock markets: currencies, spot and forward rates, pool liquidity and limits. Testnet only (TESTNET_ONLY on mainnet). */
      markets: async (/** @type {any} */ params, /** @type {any} */ opts) => get('/v1/hedges/markets', { network: networkOf(params) }, opts),
      /** Price a rate lock without opening it: the rate, margin and what settles if the rate moves. */
      quote: async (/** @type {any} */ params, /** @type {any} */ opts) => post('/v1/hedges/quote', withNetwork(params), opts),
      /** Unsigned XDR opening the rate lock, for the business's account to sign and submit. */
      create: async (/** @type {any} */ params, /** @type {any} */ opts) => post('/v1/hedges', withNetwork(params), opts),
      /** An account's rate locks, newest first, marked at today's rate. */
      list: async (/** @type {any} */ params, /** @type {any} */ opts) =>
        get('/v1/hedges', { network: networkOf(params), account: params?.account }, opts),
      /** One rate lock by id (hg_…): open, matured, settled or voided. */
      retrieve: async (/** @type {string} */ id, /** @type {any} */ params, /** @type {any} */ opts) =>
        get(`/v1/hedges/${segment(id, 'id')}`, { network: networkOf(params) }, opts),
      /** Unsigned XDR settling a matured rate lock at the oracle's fixing. Anyone may settle. */
      settle: async (/** @type {string} */ id, /** @type {any} */ params, /** @type {any} */ opts) =>
        post(`/v1/hedges/${segment(id, 'id')}/settle`, withNetwork(params), opts),
      /** Unsigned XDR sending what a settlement held for the account (say, while it had no USDC trustline). */
      claim: async (/** @type {any} */ params, /** @type {any} */ opts) => post('/v1/hedges/claim', withNetwork(params), opts),
    });

    this.swaps = Object.freeze({
      /** Swap pools: the oracle's rate, the spread, reserves, what the trading limits still allow, and breaker state. Testnet only. */
      markets: async (/** @type {any} */ params, /** @type {any} */ opts) => get('/v1/swaps/markets', { network: networkOf(params) }, opts),
      /** Price a swap with the pool contract, checking inventory and limits first. */
      quote: async (/** @type {any} */ params, /** @type {any} */ opts) => post('/v1/swaps/quote', withNetwork(params), opts),
      /** Unsigned XDR for the swap, with the minimum to receive written in, for the account to sign and submit. */
      create: async (/** @type {any} */ params, /** @type {any} */ opts) => post('/v1/swaps', withNetwork(params), opts),
    });

    this.status = Object.freeze({
      /** Pappus and the Stellar services it depends on, checked live. */
      get: async (/** @type {any} */ opts) => get('/v1/status', {}, opts),
    });

    this.simulations = Object.freeze({
      get: async (/** @type {any} */ opts) => get('/v1/simulations', {}, opts),
      setMarket: async (/** @type {any} */ params, /** @type {any} */ opts) => post('/v1/simulations/market', params, opts),
      runRemittance: async (/** @type {any} */ params, /** @type {any} */ opts) => post('/v1/simulations/remittance', params, opts),
    });
  }

  /**
   * Low-level call to any endpoint, with the same headers, retries and error mapping
   * as the typed methods. Every POST carries an Idempotency-Key (yours or a random
   * UUID) that is reused across its retries.
   *
   * @param {'GET' | 'POST'} method
   * @param {string} path e.g. "/v1/pairs"
   * @param {unknown} [body] JSON body for POST
   * @param {import('./index.js').LowLevelRequestOptions} [options]
   * @returns {Promise<any>}
   */
  async request(method, path, body, options = {}) {
    const verb = String(method).toUpperCase();
    const write = verb !== 'GET';
    const idempotencyKey = write ? (options.idempotencyKey ?? newIdempotencyKey()) : null;
    /** @type {Record<string, string>} */
    const headers = { accept: 'application/json', 'x-pappus-client': CLIENT_HEADER, ...this.#headers, ...options.headers };
    if (this.#apiKey) headers.authorization = `Bearer ${this.#apiKey}`;
    if (write) {
      headers['content-type'] = 'application/json';
      headers['idempotency-key'] = /** @type {string} */ (idempotencyKey);
    }
    // Serialised once, so every retry sends the same bytes under the same key.
    const payload = write ? JSON.stringify(body ?? {}) : undefined;
    const url = buildUrl(this.baseUrl, path, options.query);
    const maxRetries = options.maxRetries ?? this.maxRetries;
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const userSignal = options.signal;

    for (let attempt = 0; ; attempt++) {
      /** @type {PappusError} */
      let failure;
      let retryable = false;
      /** @type {number | null} */
      let wait = null;
      const timeout = Number.isFinite(timeoutMs) ? AbortSignal.timeout(timeoutMs) : null;
      const signals = /** @type {AbortSignal[]} */ ([userSignal, timeout].filter(Boolean));
      try {
        const response = await this.#fetch(url, {
          method: verb,
          headers,
          body: payload,
          signal: signals.length ? anySignal(signals) : undefined,
        });
        const text = await response.text();
        const data = parseJson(text);
        if (response.status >= 200 && response.status < 300) {
          if (data !== undefined) {
            return withResponse(data, {
              status: response.status,
              requestId: response.headers.get('x-request-id'),
              idempotencyKey,
              replayed: response.headers.get('idempotent-replayed') === 'true',
            });
          }
          failure = new PappusError('UNEXPECTED_RESPONSE', `HTTP ${response.status} with a body that is not JSON`, {
            status: response.status,
            requestId: response.headers.get('x-request-id'),
            details: { body: text.slice(0, 500) },
          });
        } else {
          failure = errorFromResponse(response.status, response.headers, data, text);
          retryable =
            response.status >= 500 ||
            response.status === 429 ||
            (response.status === 409 && failure.code === 'IDEMPOTENCY_IN_PROGRESS');
          wait = retryAfterMs(response.headers.get('retry-after'), failure.details);
        }
      } catch (error) {
        if (userSignal?.aborted) throw userSignal.reason ?? error;
        failure = timeout?.aborted
          ? new PappusError('REQUEST_TIMEOUT', `${verb} ${path} got no response within ${timeoutMs} ms`, { cause: error, details: { timeoutMs } })
          : new PappusError('NETWORK_ERROR', `${verb} ${path} failed: ${messageOf(error)}`, { cause: error });
        retryable = true;
      }
      if (!retryable || attempt >= maxRetries) throw failure;
      const delay = wait ?? backoff(attempt);
      // Asked to wait longer than we are willing to block: hand the error (with retryAfterSec) back.
      if (delay > MAX_RETRY_WAIT_MS) throw failure;
      await this.#sleep(delay, userSignal);
    }
  }

  /**
   * @param {string} hash
   * @param {import('./index.js').WaitOptions} [options]
   */
  async #wait(hash, options = {}) {
    const network = options.network ?? this.network;
    const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    const intervalMs = options.intervalMs ?? DEFAULT_WAIT_INTERVAL_MS;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        return await this.transactions.retrieve(hash, { network }, { signal: options.signal });
      } catch (error) {
        if (!(error instanceof PappusError && error.status === 404 && error.code === 'NOT_FOUND')) throw error;
      }
      const left = deadline - Date.now();
      if (left <= 0) {
        throw new PappusError('WAIT_TIMEOUT', `transaction ${hash} was not in a ledger on ${network} after ${timeoutMs} ms`, {
          details: { hash, network },
        });
      }
      await this.#sleep(Math.min(intervalMs, left), options.signal);
    }
  }

  /**
   * Quote, build, sign, submit and confirm a guarded payment in one call:
   * quote -> payment from the quote's id -> signer.signTransaction -> submit -> wait.
   *
   * Throws PappusError with code NO_SAFE_ROUTE, NO_ROUTE or NO_REFERENCE (details:
   * { verdict, reason, maxSafe, quote }) when the quote is refused; nothing is signed then.
   *
   * @param {import('./index.js').PayParams} params
   * @returns {Promise<import('./index.js').PayResult>}
   */
  async pay(params) {
    const { signer } = params ?? {};
    if (!signer || typeof signer.signTransaction !== 'function') {
      throw new PappusError('INVALID_ARGUMENT', 'pay() needs a signer with signTransaction(xdr, { networkPassphrase, address })');
    }
    const opts = { signal: params.signal };
    // One caller key covers the whole payment: each step gets its own key derived from it,
    // so repeating pay() with the same key replays the same quote, transaction and submission
    // instead of paying twice (within the server's 24-hour idempotency window).
    const step = (name) => (params.idempotencyKey ? { ...opts, idempotencyKey: `${params.idempotencyKey}.${name}` } : opts);

    const quote = await this.quotes.create(
      {
        network: params.network ?? this.network,
        from: params.from,
        to: params.to,
        amount: params.amount,
        toleranceBps: params.toleranceBps,
        feeBps: params.feeBps,
      },
      step('quote'),
    );
    if (quote.verdict !== 'ok' || !quote.id) {
      const verdict = String(quote.verdict ?? 'no_route');
      throw new PappusError(verdict.toUpperCase(), quote.reason ?? `the quote was refused: ${verdict}`, {
        status: 422,
        requestId: quote.lastResponse?.requestId ?? null,
        details: { verdict, reason: quote.reason ?? null, maxSafe: quote.maxSafe ?? null, quote },
      });
    }

    const source = params.source ?? (await addressOf(signer));
    const payment = await this.payments.create(
      { quoteId: quote.id, source, destination: params.destination, memo: params.memo, feeAccount: params.feeAccount },
      step('payment'),
    );
    const signedXdr = await signWith(signer, payment.xdr, { networkPassphrase: payment.networkPassphrase, address: source });

    /** @type {any} */
    let submission = null;
    /** @type {unknown} */
    let submitError = null;
    try {
      submission = await this.transactions.submit({ network: payment.network, xdr: signedXdr }, step('submit'));
    } catch (error) {
      if (!outcomeUnknown(error)) throw error;
      // The transaction may still land; look for it by hash until its time bound has passed.
      submitError = error;
    }
    // A wallet may change the transaction (and so its hash); the server reports the hash it submitted.
    const hash = submission?.hash ?? payment.hash;
    const untilExpiry = Date.parse(payment.expiresAt) + EXPIRY_GRACE_MS - Date.now();
    const timeoutMs = params.waitTimeoutMs ?? (Number.isFinite(untilExpiry) ? Math.max(DEFAULT_WAIT_TIMEOUT_MS / 2, untilExpiry) : DEFAULT_WAIT_TIMEOUT_MS);

    let transaction;
    try {
      transaction = await this.transactions.wait(hash, { network: payment.network, timeoutMs, signal: params.signal });
    } catch (error) {
      if (submitError && error instanceof PappusError && error.code === 'WAIT_TIMEOUT') {
        // Past its time bound the network can no longer accept it, so it was not paid.
        const expired = Date.now() > Date.parse(payment.expiresAt);
        throw new PappusError(
          'WAIT_TIMEOUT',
          `submitting ${hash} failed (${messageOf(submitError)}) and it is not on ${payment.network}; ` +
            (expired ? 'it has expired, so it was not paid' : 'its outcome is not known yet'),
          { details: { hash, network: payment.network, expired, submitError }, cause: submitError },
        );
      }
      throw error;
    }
    if (!transaction.successful) {
      throw new PappusError('TRANSACTION_FAILED', 'the transaction is in a ledger but failed', {
        status: 422,
        requestId: transaction.lastResponse?.requestId ?? null,
        details: { hash, explorer: transaction.explorer, transaction },
      });
    }
    return { hash, explorer: transaction.explorer, quote, payment, submission, transaction };
  }
}

export default Pappus;
