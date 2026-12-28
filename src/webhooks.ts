// Webhooks. Events are stored first and delivered after, so a slow or failing
// endpoint never holds up the API and nothing is lost on a restart. Each POST
// carries `Pappus-Signature: t=<unix>,v1=<hmac>` over `${t}.${body}`, the scheme
// Stripe made familiar. Failures retry with backoff for about a day and a half.

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { all, get, newId, randomId, run } from './db.ts';
import { PappusError } from './errors.ts';
import { derivedSecret } from './tokens.ts';
import { isMode, type Mode } from './context.ts';

export const API_VERSION = '2026-12-01';

/** Every event type, with what it means. The console and docs read this list. */
export const EVENT_TYPES: Record<string, string> = {
  'payment.succeeded': 'A guarded payment settled at or above its floor.',
  'payment.failed': 'The network refused a payment, usually because the market could not pay the floor.',
  'payment.expired': 'A payment was built but never submitted before its time limit.',
  'account.created': 'A smart account was deployed.',
  'transfer.succeeded': 'An owner or agent key moved funds out of an account.',
  'agent.added': 'The owner granted an agent key.',
  'agent.removed': 'An agent key was removed, by the owner or by itself.',
  'agent.revoked_all': 'The owner switched off every agent key at once.',
  'account.swaps_set': 'The owner let agents convert through the FX Router, or stopped them.',
  'swap.succeeded': "An owner or agent key converted the account's coins through the FX Router.",
  'agent.refused': "The account refused an agent's transfer or swap: over its limit, wrong payee, expired or revoked.",
  'account.owner_rotated': 'The owner key was replaced.',
  'grant.approved': 'The owner approved an agent key you asked for with an approval link.',
  'grant.expired': 'An approval link expired before the owner approved it.',
  'deposit.completed': 'USDC sent over CCTP was minted on Stellar.',
  'cashout.awaiting_payment': 'The anchor has the payer\'s details and is waiting for the stablecoins.',
  'cashout.completed': 'The anchor paid out to the bank account.',
  'cashout.failed': 'A cash-out was refunded, expired or failed at the anchor.',
};

const PING = 'ping';
const MAX_ENDPOINTS = 10;
/** Seconds to wait before each attempt: 8 tries over about 36 hours. */
export const BACKOFF_SEC = [0, 60, 300, 1800, 7200, 21_600, 43_200, 86_400];
const TIMEOUT_MS = 10_000;
const ROTATION_GRACE_MS = 24 * 60 * 60 * 1000;

// --- Secrets at rest ------------------------------------------------------------

const hexKey = (value: string | undefined) => {
  const hex = value?.trim();
  return hex && /^[0-9a-f]{64}$/i.test(hex) ? Buffer.from(hex, 'hex') : null;
};

/** The key new secrets are sealed with: PAPPUS_DATA_KEY, else one derived from the relayer secret. */
function dataKey(): Buffer {
  return hexKey(process.env.PAPPUS_DATA_KEY) ?? derivedSecret('data-key');
}

/**
 * Every key a stored secret may be sealed with, newest first: the current key,
 * PAPPUS_DATA_KEY_PREVIOUS while a rotation is under way, and the relayer-derived
 * key that sealed secrets before PAPPUS_DATA_KEY was set.
 */
function keyring(): Buffer[] {
  const keys = [dataKey()];
  const previous = hexKey(process.env.PAPPUS_DATA_KEY_PREVIOUS);
  if (previous) keys.push(previous);
  if (hexKey(process.env.PAPPUS_DATA_KEY)) keys.push(derivedSecret('data-key'));
  return keys.filter((k, i) => keys.findIndex((o) => o.equals(k)) === i);
}

export function seal(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', dataKey(), iv);
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return `v1.${iv.toString('base64url')}.${body.toString('base64url')}`;
}

function openWith(key: Buffer, iv: string, raw: Buffer): string {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  return Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]).toString('utf8');
}

/** Opens a sealed secret with whichever key in the ring sealed it. `current` says whether that was the current key. */
export function unsealDetailed(sealed: string): { plain: string; current: boolean } {
  const [v, iv, body] = sealed.split('.');
  if (v !== 'v1' || !iv || !body) throw new Error('unknown sealed format');
  const raw = Buffer.from(body, 'base64url');
  const ring = keyring();
  for (let i = 0; i < ring.length; i++) {
    try {
      return { plain: openWith(ring[i], iv, raw), current: i === 0 };
    } catch {
      // try the next key
    }
  }
  throw new Error('no data key opens this secret');
}

export function unseal(sealed: string): string {
  return unsealDetailed(sealed).plain;
}

/** Columns that hold sealed secrets. resealAll moves each onto the current key. */
export const SEALED_COLUMNS: Array<{ table: string; column: string }> = [
  { table: 'webhook_endpoints', column: 'secret' },
  { table: 'webhook_endpoints', column: 'previous_secret' },
  { table: 'cashouts', column: 'token' },
];

/**
 * Re-seals every stored secret that an older key sealed, so a retired key can be
 * dropped. Runs at start-up; returns how many it moved and how many no key opens.
 */
export function resealAll(): { resealed: number; unreadable: number } {
  let resealed = 0;
  let unreadable = 0;
  for (const { table, column } of SEALED_COLUMNS) {
    const rows = all<{ rowid: number; value: string }>(`SELECT rowid, ${column} AS value FROM ${table} WHERE ${column} IS NOT NULL`);
    for (const row of rows) {
      try {
        const { plain, current } = unsealDetailed(row.value);
        if (current) continue;
        run(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`, seal(plain), row.rowid);
        resealed++;
      } catch {
        unreadable++;
      }
    }
  }
  return { resealed, unreadable };
}

// --- Signing ------------------------------------------------------------------------

export function signatureHeader(payload: string, secrets: string[], timestamp = Math.floor(Date.now() / 1000)): string {
  const parts = secrets.map((s) => `v1=${createHmac('sha256', s).update(`${timestamp}.${payload}`).digest('hex')}`);
  return [`t=${timestamp}`, ...parts].join(',');
}

// --- Destinations -------------------------------------------------------------------

const blocked = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32], ['64:ff9b::', 96]] as const) {
  blocked.addSubnet(net, bits, 'ipv6');
}

const allowPrivate = () => process.env.PAPPUS_WEBHOOK_ALLOW_PRIVATE === '1';

export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blocked.check(address, 'ipv4');
  if (family === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped) return blocked.check(mapped[1], 'ipv4');
    return blocked.check(address, 'ipv6');
  }
  return true;
}

/**
 * DNS lookup that refuses private addresses. It runs when the socket connects,
 * so a name that resolves to a public address at save time and a private one
 * later (DNS rebinding) is still refused.
 */
function safeLookup(hostname: string, options: object, callback: (...args: unknown[]) => void) {
  dnsLookup(hostname, { ...(options as Record<string, unknown>), all: true }, (error, addresses: LookupAddress[]) => {
    if (error) return callback(error);
    const usable = allowPrivate() ? addresses : addresses.filter((a) => !isPrivateAddress(a.address));
    if (usable.length === 0) return callback(Object.assign(new Error(`${hostname} resolves to a private address`), { code: 'EPRIVATE' }));
    if ((options as { all?: boolean }).all) return callback(null, usable);
    callback(null, usable[0].address, usable[0].family);
  });
}

export function validateUrl(value: unknown, mode: Mode): string {
  if (typeof value !== 'string' || value.length > 2048) throw new PappusError('INVALID_WEBHOOK_URL', 'url must be an absolute URL up to 2048 characters');
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new PappusError('INVALID_WEBHOOK_URL', 'url must be an absolute URL such as https://example.com/pappus/webhooks');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new PappusError('INVALID_WEBHOOK_URL', 'url must use https');
  if (mode === 'live' && url.protocol !== 'https:') throw new PappusError('INVALID_WEBHOOK_URL', 'live endpoints must use https');
  if (url.username || url.password) throw new PappusError('INVALID_WEBHOOK_URL', 'put credentials in your handler, not in the URL');
  if (!allowPrivate()) {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local') || (isIP(host) && isPrivateAddress(host))) {
      throw new PappusError('INVALID_WEBHOOK_URL', 'url must be reachable from the internet; for local testing use a tunnel such as ngrok or cloudflared');
    }
  }
  url.hash = '';
  return url.toString();
}

function validateEvents(value: unknown): string[] {
  if (value === undefined) return ['*'];
  const list = Array.isArray(value) ? value : [value];
  if (list.length === 0) throw new PappusError('INVALID_EVENTS', 'choose at least one event, or "*" for all');
  const out = [...new Set(list.map(String))];
  for (const type of out) {
    if (type !== '*' && !EVENT_TYPES[type]) throw new PappusError('INVALID_EVENTS', `unknown event type ${type}`, 400, { known: Object.keys(EVENT_TYPES) });
  }
  return out.includes('*') ? ['*'] : out;
}

// --- Endpoints ----------------------------------------------------------------------

interface EndpointRow {
  id: string;
  workspace_id: string;
  mode: Mode;
  url: string;
  description: string | null;
  events: string;
  secret: string;
  previous_secret: string | null;
  previous_expires_at: number | null;
  enabled: number;
  created_at: number;
  disabled_reason: string | null;
}

const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);

function endpointJson(row: EndpointRow) {
  const stats = get<{ ok: number; failed: number; pending: number; last: number | null }>(
    `SELECT SUM(status = 'succeeded') AS ok, SUM(status = 'failed') AS failed, SUM(status = 'pending') AS pending, MAX(updated_at) AS last
       FROM deliveries WHERE endpoint_id = ? AND created_at > ?`,
    row.id,
    Date.now() - 7 * 86_400_000,
  );
  return {
    id: row.id,
    mode: row.mode,
    url: row.url,
    description: row.description,
    events: JSON.parse(row.events) as string[],
    enabled: row.enabled === 1,
    disabledReason: row.disabled_reason,
    createdAt: iso(row.created_at),
    lastWeek: { succeeded: stats?.ok ?? 0, failed: stats?.failed ?? 0, pending: stats?.pending ?? 0, lastDeliveryAt: iso(stats?.last) },
  };
}

function ownEndpoint(workspaceId: string, id: string): EndpointRow {
  const row = get<EndpointRow>('SELECT * FROM webhook_endpoints WHERE id = ? AND workspace_id = ?', id, workspaceId);
  if (!row) throw new PappusError('NOT_FOUND', 'no such webhook endpoint', 404);
  return row;
}

const newSecret = () => `whsec_${randomId(32)}`;

export function listEndpoints(workspaceId: string, mode?: Mode) {
  const rows = mode
    ? all<EndpointRow>('SELECT * FROM webhook_endpoints WHERE workspace_id = ? AND mode = ? ORDER BY created_at DESC', workspaceId, mode)
    : all<EndpointRow>('SELECT * FROM webhook_endpoints WHERE workspace_id = ? ORDER BY created_at DESC', workspaceId);
  return rows.map(endpointJson);
}

export function createEndpoint(workspaceId: string, input: Record<string, unknown>) {
  const mode = input.mode ?? 'test';
  if (!isMode(mode)) throw new PappusError('INVALID_MODE', 'mode must be "test" or "live"');
  const url = validateUrl(input.url, mode);
  const events = validateEvents(input.events);
  const description = typeof input.description === 'string' ? input.description.trim().slice(0, 120) || null : null;
  const count = get<{ n: number }>('SELECT COUNT(*) AS n FROM webhook_endpoints WHERE workspace_id = ? AND mode = ?', workspaceId, mode)?.n ?? 0;
  if (count >= MAX_ENDPOINTS) throw new PappusError('TOO_MANY_ENDPOINTS', `at most ${MAX_ENDPOINTS} endpoints per mode`, 409);
  const id = newId('we', 16);
  const secret = newSecret();
  run(
    'INSERT INTO webhook_endpoints (id, workspace_id, mode, url, description, events, secret, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)',
    id,
    workspaceId,
    mode,
    url,
    description,
    JSON.stringify(events),
    seal(secret),
    Date.now(),
  );
  return { endpoint: endpointJson(ownEndpoint(workspaceId, id)), secret };
}

export function updateEndpoint(workspaceId: string, id: string, input: Record<string, unknown>) {
  const row = ownEndpoint(workspaceId, id);
  if (input.url !== undefined) run('UPDATE webhook_endpoints SET url = ? WHERE id = ?', validateUrl(input.url, row.mode), id);
  if (input.events !== undefined) run('UPDATE webhook_endpoints SET events = ? WHERE id = ?', JSON.stringify(validateEvents(input.events)), id);
  if (input.description !== undefined) {
    run('UPDATE webhook_endpoints SET description = ? WHERE id = ?', typeof input.description === 'string' ? input.description.trim().slice(0, 120) || null : null, id);
  }
  if (input.enabled !== undefined) {
    run('UPDATE webhook_endpoints SET enabled = ?, disabled_reason = NULL WHERE id = ?', input.enabled ? 1 : 0, id);
  }
  return endpointJson(ownEndpoint(workspaceId, id));
}

export function deleteEndpoint(workspaceId: string, id: string) {
  ownEndpoint(workspaceId, id);
  run('DELETE FROM webhook_endpoints WHERE id = ?', id);
  return { id, deleted: true };
}

export function revealSecret(workspaceId: string, id: string) {
  return { secret: unseal(ownEndpoint(workspaceId, id).secret) };
}

/** A new signing secret. The old one keeps signing alongside it for 24 hours, so receivers can switch over. */
export function rotateSecret(workspaceId: string, id: string) {
  const row = ownEndpoint(workspaceId, id);
  const secret = newSecret();
  run(
    'UPDATE webhook_endpoints SET secret = ?, previous_secret = ?, previous_expires_at = ? WHERE id = ?',
    seal(secret),
    row.secret,
    Date.now() + ROTATION_GRACE_MS,
    id,
  );
  return { secret, previousSecretExpiresAt: iso(Date.now() + ROTATION_GRACE_MS) };
}

// --- Events -------------------------------------------------------------------------

interface EventRow {
  id: string;
  workspace_id: string;
  mode: Mode;
  type: string;
  data: string;
  created_at: number;
}

export function eventJson(row: EventRow) {
  return { id: row.id, object: 'event', type: row.type, apiVersion: API_VERSION, created: iso(row.created_at), mode: row.mode, data: JSON.parse(row.data) as unknown };
}

let wake: (() => void) | null = null;

/** Records an event and queues it for every endpoint that wants it. */
export function emit(workspaceId: string, mode: Mode, type: string, data: unknown, now = Date.now()) {
  const id = newId('evt');
  run('INSERT INTO events (id, workspace_id, mode, type, data, created_at) VALUES (?, ?, ?, ?, ?, ?)', id, workspaceId, mode, type, JSON.stringify(data), now);
  const endpoints = all<EndpointRow>('SELECT * FROM webhook_endpoints WHERE workspace_id = ? AND mode = ? AND enabled = 1', workspaceId, mode);
  let queued = 0;
  for (const e of endpoints) {
    const wants = JSON.parse(e.events) as string[];
    if (!wants.includes('*') && !wants.includes(type)) continue;
    run(
      "INSERT INTO deliveries (id, event_id, endpoint_id, status, attempts, next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, 'pending', 0, ?, ?, ?)",
      newId('whd'),
      id,
      e.id,
      now,
      now,
      now,
    );
    queued++;
  }
  if (queued) wake?.();
  return eventJson(get<EventRow>('SELECT * FROM events WHERE id = ?', id)!);
}

export function listEvents(workspaceId: string, mode: Mode, options: { type?: string; before?: string; limit?: number } = {}) {
  const limit = Math.min(Math.max(Number(options.limit ?? 25) || 25, 1), 100);
  const before = options.before ? get<{ created_at: number }>('SELECT created_at FROM events WHERE id = ? AND workspace_id = ?', options.before, workspaceId)?.created_at : undefined;
  const rows = all<EventRow>(
    `SELECT * FROM events WHERE workspace_id = ? AND mode = ?${options.type ? ' AND type = ?' : ''}${before ? ' AND (created_at < ? OR (created_at = ? AND id < ?))' : ''} ORDER BY created_at DESC, id DESC LIMIT ?`,
    ...([workspaceId, mode, ...(options.type ? [options.type] : []), ...(before ? [before, before, options.before!] : []), limit + 1] as Array<string | number>),
  );
  return { data: rows.slice(0, limit).map(eventJson), hasMore: rows.length > limit };
}

export function getEvent(workspaceId: string, id: string, mode?: Mode) {
  const row = get<EventRow>('SELECT * FROM events WHERE id = ? AND workspace_id = ?', id, workspaceId);
  if (!row || (mode && row.mode !== mode)) throw new PappusError('NOT_FOUND', `no event ${id}`, 404);
  return eventJson(row);
}

// --- Deliveries ---------------------------------------------------------------------

interface DeliveryRow {
  id: string;
  event_id: string;
  endpoint_id: string;
  status: 'pending' | 'succeeded' | 'failed';
  attempts: number;
  next_attempt_at: number | null;
  last_status: number | null;
  last_error: string | null;
  last_duration_ms: number | null;
  last_response: string | null;
  created_at: number;
  updated_at: number;
}

function deliveryJson(row: DeliveryRow & { type?: string }) {
  return {
    id: row.id,
    eventId: row.event_id,
    eventType: row.type ?? null,
    endpointId: row.endpoint_id,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.status === 'pending' ? iso(row.next_attempt_at) : null,
    responseStatus: row.last_status,
    error: row.last_error,
    durationMs: row.last_duration_ms,
    response: row.last_response,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export function listDeliveries(workspaceId: string, options: { endpointId?: string; eventId?: string; limit?: number }) {
  const limit = Math.min(Math.max(Number(options.limit ?? 30) || 30, 1), 100);
  const rows = all<DeliveryRow & { type: string }>(
    `SELECT d.*, e.type FROM deliveries d JOIN events e ON e.id = d.event_id
      WHERE e.workspace_id = ?${options.endpointId ? ' AND d.endpoint_id = ?' : ''}${options.eventId ? ' AND d.event_id = ?' : ''}
      ORDER BY d.created_at DESC LIMIT ?`,
    ...([workspaceId, ...(options.endpointId ? [options.endpointId] : []), ...(options.eventId ? [options.eventId] : []), limit] as Array<string | number>),
  );
  return rows.map(deliveryJson);
}

/** Queues a fresh attempt now, whatever the delivery's state. */
export function retryDelivery(workspaceId: string, id: string) {
  const row = get<DeliveryRow>(
    'SELECT d.* FROM deliveries d JOIN events e ON e.id = d.event_id WHERE d.id = ? AND e.workspace_id = ?',
    id,
    workspaceId,
  );
  if (!row) throw new PappusError('NOT_FOUND', 'no such delivery', 404);
  const now = Date.now();
  run("UPDATE deliveries SET status = 'pending', next_attempt_at = ?, updated_at = ? WHERE id = ?", now, now, id);
  wake?.();
  return deliveryJson(get<DeliveryRow>('SELECT * FROM deliveries WHERE id = ?', id)!);
}

interface Outcome {
  status: number | null;
  error: string | null;
  durationMs: number;
  response: string | null;
}

/** One POST to an endpoint. Never throws. */
export function post(url: string, payload: string, headers: Record<string, string>): Promise<Outcome> {
  const started = Date.now();
  return new Promise((resolve) => {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      return resolve({ status: null, error: 'invalid URL', durationMs: 0, response: null });
    }
    const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = send(
      target,
      {
        method: 'POST',
        lookup: safeLookup as never,
        timeout: TIMEOUT_MS,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), 'user-agent': 'Pappus-Webhooks/1.0 (+https://pappus.dev/docs#webhooks)', ...headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          if (size < 2048) chunks.push(c);
          size += c.length;
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8').slice(0, 1024);
          const ok = (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300;
          resolve({ status: res.statusCode ?? null, error: ok ? null : `endpoint answered ${res.statusCode}`, durationMs: Date.now() - started, response: text || null });
        });
        res.on('error', (e) => resolve({ status: res.statusCode ?? null, error: e.message, durationMs: Date.now() - started, response: null }));
      },
    );
    req.on('timeout', () => req.destroy(new Error(`no answer within ${TIMEOUT_MS / 1000} s`)));
    // `timeout` only notices an idle socket; this bounds the whole exchange, so an
    // endpoint that answers one byte at a time can't hold a delivery open.
    const deadline = setTimeout(() => req.destroy(new Error(`no complete answer within ${TIMEOUT_MS / 1000} s`)), TIMEOUT_MS);
    deadline.unref();
    req.on('close', () => clearTimeout(deadline));
    req.on('error', (e: Error & { code?: string }) =>
      resolve({ status: null, error: e.code === 'EPRIVATE' ? e.message : e.message || String(e.code), durationMs: Date.now() - started, response: null }),
    );
    req.end(payload);
  });
}

async function attempt(delivery: DeliveryRow, now = Date.now(), final = false) {
  const endpoint = get<EndpointRow>('SELECT * FROM webhook_endpoints WHERE id = ?', delivery.endpoint_id);
  const event = get<EventRow>('SELECT * FROM events WHERE id = ?', delivery.event_id);
  if (!endpoint || !event) return run('DELETE FROM deliveries WHERE id = ?', delivery.id);
  if (!endpoint.enabled) {
    return run("UPDATE deliveries SET status = 'failed', last_error = 'endpoint disabled', updated_at = ? WHERE id = ?", now, delivery.id);
  }
  const payload = JSON.stringify(eventJson(event));
  const secrets = [unseal(endpoint.secret)];
  if (endpoint.previous_secret && (endpoint.previous_expires_at ?? 0) > now) secrets.push(unseal(endpoint.previous_secret));
  const number = delivery.attempts + 1;
  const outcome = await post(endpoint.url, payload, {
    'pappus-signature': signatureHeader(payload, secrets),
    'pappus-event-id': event.id,
    'pappus-event-type': event.type,
    'pappus-delivery-id': delivery.id,
    'pappus-delivery-attempt': String(number),
  });
  const done = Date.now();
  const ok = outcome.error === null;
  const exhausted = final || number >= BACKOFF_SEC.length;
  const status = ok ? 'succeeded' : exhausted ? 'failed' : 'pending';
  run(
    `UPDATE deliveries SET status = ?, attempts = ?, next_attempt_at = ?, last_status = ?, last_error = ?, last_duration_ms = ?, last_response = ?, updated_at = ? WHERE id = ?`,
    status,
    number,
    status === 'pending' ? done + BACKOFF_SEC[number] * 1000 : null,
    outcome.status,
    outcome.error,
    outcome.durationMs,
    outcome.response,
    done,
    delivery.id,
  );
  if (status === 'failed') maybeDisable(endpoint, done);
  return status;
}

/** An endpoint that has failed everything for three days is switched off, with the reason shown in the console. */
function maybeDisable(endpoint: EndpointRow, now: number) {
  const since = now - 3 * 86_400_000;
  if (endpoint.created_at > since) return;
  const stats = get<{ ok: number; failed: number }>(
    "SELECT SUM(status = 'succeeded') AS ok, SUM(status = 'failed') AS failed FROM deliveries WHERE endpoint_id = ? AND updated_at > ?",
    endpoint.id,
    since,
  );
  if ((stats?.ok ?? 0) === 0 && (stats?.failed ?? 0) >= 5) {
    run("UPDATE webhook_endpoints SET enabled = 0, disabled_reason = 'every delivery failed for 3 days' WHERE id = ?", endpoint.id);
  }
}

/** Sends a `ping` event to one endpoint now and returns how it went. */
export async function sendTest(workspaceId: string, id: string) {
  const endpoint = ownEndpoint(workspaceId, id);
  const now = Date.now();
  const eventId = newId('evt');
  const data = { message: 'A test event from the Pappus console. Answer with any 2xx status.' };
  run('INSERT INTO events (id, workspace_id, mode, type, data, created_at) VALUES (?, ?, ?, ?, ?, ?)', eventId, workspaceId, endpoint.mode, PING, JSON.stringify(data), now);
  const deliveryId = newId('whd');
  run(
    "INSERT INTO deliveries (id, event_id, endpoint_id, status, attempts, next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, 'pending', 0, NULL, ?, ?)",
    deliveryId,
    eventId,
    endpoint.id,
    now,
    now,
  );
  const row = get<DeliveryRow>('SELECT * FROM deliveries WHERE id = ?', deliveryId)!;
  // A test is one attempt: a failure is reported, not retried.
  await attempt(row, now, true);
  return deliveryJson({ ...get<DeliveryRow>('SELECT * FROM deliveries WHERE id = ?', deliveryId)!, type: PING });
}

// --- Worker ---------------------------------------------------------------------------

let timer: NodeJS.Timeout | null = null;
/** Deliveries being attempted, by id, with their endpoint. */
const inFlight = new Map<string, { endpoint: string; done: Promise<unknown> }>();
const MAX_IN_FLIGHT = 50;
const MAX_PER_ENDPOINT = 5;

/** An attempt that threw before recording itself (say, a secret that can't be unsealed) counts as a failed attempt. */
function recordCrash(d: DeliveryRow, error: unknown, now = Date.now()) {
  console.error(JSON.stringify({ level: 'error', msg: 'webhook delivery crashed', delivery: d.id, error: String(error) }));
  const number = d.attempts + 1;
  const exhausted = number >= BACKOFF_SEC.length;
  run(
    'UPDATE deliveries SET status = ?, attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ? WHERE id = ?',
    exhausted ? 'failed' : 'pending',
    number,
    exhausted ? null : now + BACKOFF_SEC[number] * 1000,
    'the delivery could not be prepared; it will be retried',
    now,
    d.id,
  );
}

/**
 * Starts whatever is due and returns once those attempts finish. Each delivery runs
 * on its own, so a slow endpoint holds only its own slots (at most MAX_PER_ENDPOINT),
 * never the next batch for everyone else.
 */
export async function deliverDue(now = Date.now()) {
  const room = MAX_IN_FLIGHT - inFlight.size;
  if (room <= 0) return;
  const due = all<DeliveryRow>(
    "SELECT * FROM deliveries WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT ?",
    now,
    room + inFlight.size,
  );
  const perEndpoint = new Map<string, number>();
  for (const f of inFlight.values()) perEndpoint.set(f.endpoint, (perEndpoint.get(f.endpoint) ?? 0) + 1);
  const started: Promise<unknown>[] = [];
  for (const d of due) {
    if (started.length >= room) break;
    if (inFlight.has(d.id) || (perEndpoint.get(d.endpoint_id) ?? 0) >= MAX_PER_ENDPOINT) continue;
    perEndpoint.set(d.endpoint_id, (perEndpoint.get(d.endpoint_id) ?? 0) + 1);
    const done = attempt(d)
      .catch((e: unknown) => {
        try {
          recordCrash(d, e);
        } catch (inner) {
          console.error('webhook delivery', d.id, inner);
        }
      })
      .finally(() => inFlight.delete(d.id));
    inFlight.set(d.id, { endpoint: d.endpoint_id, done });
    started.push(done);
  }
  await Promise.all(started);
}

export function startWebhookWorker(intervalMs = 2000) {
  if (timer) return;
  let soon: NodeJS.Timeout | null = null;
  wake = () => {
    soon ??= setTimeout(() => {
      soon = null;
      void deliverDue();
    }, 50);
    soon.unref();
  };
  timer = setInterval(() => void deliverDue(), intervalMs);
  timer.unref();
}

export async function stopWebhookWorker() {
  if (timer) clearInterval(timer);
  timer = null;
  wake = null;
  await Promise.all([...inFlight.values()].map((f) => f.done));
}
