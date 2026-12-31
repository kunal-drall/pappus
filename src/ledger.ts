// What a workspace sees of its own traffic: the request log, daily usage, the
// payments its keys built or submitted, and the events those produce. Payments
// are followed to a final state (succeeded, failed or expired) even when the
// payer's wallet submits straight to Stellar instead of through Pappus.

import { publicOrigin } from './context.ts';
import { all, get, run, snapshotDatabase } from './db.ts';
import { PappusError } from './errors.ts';
import type { ApiKeyContext, Mode, RequestContext } from './context.ts';
import { emit } from './webhooks.ts';
import { getTransaction } from './payments.ts';
import { getGrant } from './grants.ts';
import { sweepSessions } from './identity.ts';
import { checkCashouts } from './cashout.ts';
import { settleMatured } from './hedge.ts';
import { renewAccounts } from './renew.ts';
import { mirrorTreasuryPrice } from './feed.ts';

const DAY_MS = 86_400_000;
const LOG_DAYS = 14;
const EVENT_DAYS = 30;
const BODY_LIMIT = 8192;

const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);

// --- Request log ------------------------------------------------------------------

/** Text of a body for the log, cut to 8 KB. */
function clip(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const text = typeof value === 'string' ? value : JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
  if (!text || text === '{}') return null;
  return text.length > BODY_LIMIT ? `${text.slice(0, BODY_LIMIT)}…` : text;
}

/**
 * Fields never kept in the request log: an end user's signed SEP-10 challenge, and
 * the anchor's interactive URL, which carries the user's session with the anchor.
 */
function redact(value: unknown, route: string): unknown {
  const hide = new Set(['signedChallenge', ...(route.includes('cashout') ? ['url'] : [])]);
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== 'object') return v;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, hide.has(k) && typeof x === 'string' ? '[redacted]' : walk(x)]));
  };
  return walk(value);
}

export function recordRequest(
  ctx: RequestContext,
  info: { method: string; path: string; route: string; status: number; durationMs: number; errorCode: string | null; requestBody: unknown; responseBody: unknown },
  now = Date.now(),
) {
  const key = ctx.key;
  if (!key) return;
  run(
    `INSERT OR REPLACE INTO request_log (id, workspace_id, key_id, mode, method, path, route, status, duration_ms, error_code, ip, origin, request_body, response_body, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ctx.requestId,
    key.workspaceId,
    key.id,
    key.mode,
    info.method,
    info.path.slice(0, 300),
    info.route,
    info.status,
    Math.round(info.durationMs),
    info.errorCode,
    ctx.ip,
    ctx.origin,
    clip(redact(info.requestBody, info.route)),
    clip(redact(info.responseBody, info.route)),
    now,
  );
  run(
    `INSERT INTO usage_daily (workspace_id, mode, day, route, requests, errors) VALUES (?, ?, ?, ?, 1, ?)
     ON CONFLICT (workspace_id, mode, day, route) DO UPDATE SET requests = requests + 1, errors = errors + excluded.errors`,
    key.workspaceId,
    key.mode,
    new Date(now).toISOString().slice(0, 10),
    `${info.method} ${info.route}`,
    info.status >= 400 ? 1 : 0,
  );
}

interface LogRow {
  id: string;
  key_id: string;
  mode: Mode;
  method: string;
  path: string;
  route: string;
  status: number;
  duration_ms: number;
  error_code: string | null;
  ip: string | null;
  origin: string | null;
  request_body: string | null;
  response_body: string | null;
  at: number;
}

const logJson = (r: LogRow, full = false) => ({
  id: r.id,
  keyId: r.key_id,
  mode: r.mode,
  method: r.method,
  path: r.path,
  route: r.route,
  status: r.status,
  durationMs: r.duration_ms,
  errorCode: r.error_code,
  at: iso(r.at),
  ...(full ? { ip: r.ip, origin: r.origin, requestBody: r.request_body, responseBody: r.response_body } : {}),
});

export function listLogs(workspaceId: string, mode: Mode, options: { status?: string; before?: string; limit?: number; keyId?: string; q?: string } = {}) {
  const limit = Math.min(Math.max(Number(options.limit ?? 50) || 50, 1), 200);
  const where = ['workspace_id = ?', 'mode = ?'];
  const params: Array<string | number> = [workspaceId, mode];
  if (options.status === 'failed') where.push('status >= 400');
  else if (options.status === 'succeeded') where.push('status < 400');
  if (options.keyId) where.push('key_id = ?'), params.push(options.keyId);
  if (options.q) {
    const like = `%${options.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    // MCP tool calls are found by tool name too: their path is always /mcp.
    where.push("(path LIKE ? ESCAPE '\\' OR (method = 'MCP' AND route LIKE ? ESCAPE '\\') OR id = ? OR error_code = ?)"), params.push(like, like, options.q, options.q.toUpperCase());
  }
  if (options.before) {
    // (at, id) is the sort key, so two requests in the same millisecond are neither repeated nor skipped.
    const at = get<{ at: number }>('SELECT at FROM request_log WHERE id = ? AND workspace_id = ?', options.before, workspaceId)?.at;
    if (at) where.push('(at < ? OR (at = ? AND id < ?))'), params.push(at, at, options.before);
  }
  const rows = all<LogRow>(`SELECT * FROM request_log WHERE ${where.join(' AND ')} ORDER BY at DESC, id DESC LIMIT ?`, ...params, limit + 1);
  return { data: rows.slice(0, limit).map((r) => logJson(r)), hasMore: rows.length > limit };
}

export function getLog(workspaceId: string, id: string) {
  const row = get<LogRow>('SELECT * FROM request_log WHERE id = ? AND workspace_id = ?', id, workspaceId);
  if (!row) throw new PappusError('NOT_FOUND', 'no such request in the last 14 days', 404);
  return logJson(row, true);
}

export function usage(workspaceId: string, mode: Mode, days = 30, now = Date.now()) {
  const span = Number.isFinite(days) ? Math.min(Math.max(Math.trunc(days), 1), 90) : 30;
  const from = new Date(now - (span - 1) * DAY_MS).toISOString().slice(0, 10);
  const rows = all<{ day: string; route: string; requests: number; errors: number }>(
    'SELECT day, route, requests, errors FROM usage_daily WHERE workspace_id = ? AND mode = ? AND day >= ?',
    workspaceId,
    mode,
    from,
  );
  const byDay = new Map<string, { requests: number; errors: number }>();
  const byRoute = new Map<string, { requests: number; errors: number }>();
  for (const r of rows) {
    const d = byDay.get(r.day) ?? { requests: 0, errors: 0 };
    d.requests += r.requests;
    d.errors += r.errors;
    byDay.set(r.day, d);
    const e = byRoute.get(r.route) ?? { requests: 0, errors: 0 };
    e.requests += r.requests;
    e.errors += r.errors;
    byRoute.set(r.route, e);
  }
  const daily = Array.from({ length: span }, (_, i) => {
    const day = new Date(now - (span - 1 - i) * DAY_MS).toISOString().slice(0, 10);
    return { day, ...(byDay.get(day) ?? { requests: 0, errors: 0 }) };
  });
  const endpoints = [...byRoute].map(([route, v]) => ({ route, ...v })).sort((a, b) => b.requests - a.requests);
  return { mode, days: span, daily, endpoints, total: daily.reduce((s, d) => s + d.requests, 0), errors: daily.reduce((s, d) => s + d.errors, 0) };
}

// --- Payments -----------------------------------------------------------------------

type PaymentStatus = 'created' | 'submitted' | 'succeeded' | 'failed' | 'expired';

interface PaymentRow {
  id: string;
  workspace_id: string;
  mode: Mode;
  network: string;
  status: PaymentStatus;
  source: string | null;
  destination: string | null;
  from_code: string | null;
  to_code: string | null;
  amount: string | null;
  dest_min: string | null;
  expected_out: string | null;
  delivered: string | null;
  result_code: string | null;
  ledger: number | null;
  expires_at: number | null;
  key_id: string | null;
  link_id: string | null;
  created_at: number;
  updated_at: number;
}

const EXPLORER: Record<string, string> = { testnet: 'https://stellar.expert/explorer/testnet', mainnet: 'https://stellar.expert/explorer/public' };

export function paymentJson(r: PaymentRow) {
  return {
    id: r.id,
    object: 'payment',
    status: r.status,
    mode: r.mode,
    network: r.network,
    from: r.from_code,
    to: r.to_code,
    amount: r.amount,
    floor: r.dest_min,
    expected: r.expected_out,
    delivered: r.delivered,
    source: r.source,
    destination: r.destination,
    resultCode: r.result_code,
    ledger: r.ledger,
    expiresAt: iso(r.expires_at),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
    explorer: `${EXPLORER[r.network] ?? EXPLORER.testnet}/tx/${r.id}`,
    receipt: `${publicOrigin()}/t/${r.id}?network=${r.network}`,
    paymentLink: r.link_id ?? null,
  };
}

const paymentRow = (id: string) => get<PaymentRow>('SELECT * FROM payments WHERE id = ?', id);

/** Who a tracked payment belongs to: a key's workspace, or a payment link's. */
type PaymentOwner = Pick<ApiKeyContext, 'workspaceId' | 'mode'> & { id: string | null };

/** A payment built with a key or through a payment link: remembered so its outcome reaches the workspace. */
export function trackBuiltPayment(
  key: PaymentOwner,
  built: { hash: string; network: string; destMin: string; expectedOut: string; expiresAt: string; quote?: { from?: { code?: string } | string; to?: { code?: string } | string; amount?: string } | null },
  input: { source?: unknown; destination?: unknown; from?: unknown; to?: unknown; amount?: unknown },
  now = Date.now(),
  linkId: string | null = null,
) {
  const code = (v: unknown) => (typeof v === 'string' ? v : v && typeof v === 'object' && 'code' in v ? String((v as { code: unknown }).code) : null);
  const existing = paymentRow(built.hash);
  if (existing) return;
  run(
    `INSERT INTO payments (id, workspace_id, mode, network, status, source, destination, from_code, to_code, amount, dest_min, expected_out, expires_at, key_id, link_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'created', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    built.hash,
    key.workspaceId,
    key.mode,
    built.network,
    typeof input.source === 'string' ? input.source : null,
    typeof input.destination === 'string' ? input.destination : typeof input.source === 'string' ? input.source : null,
    code(built.quote?.from) ?? code(input.from),
    code(built.quote?.to) ?? code(input.to),
    typeof built.quote?.amount === 'string' ? built.quote.amount : typeof input.amount === 'string' ? input.amount : null,
    built.destMin,
    built.expectedOut,
    Date.parse(built.expiresAt) || null,
    key.id,
    linkId,
    now,
    now,
  );
}

/** Without a time bound in the envelope, a transaction never seen in a ledger is given up on after this long. */
const UNBOUNDED_EXPIRY_MS = DAY_MS;

/**
 * A transaction submitted with a key. The outcome is read back from Horizon after the response is sent.
 * `expiresAt` is the envelope's upper time bound (ms), after which it can never land.
 */
export function trackSubmission(key: ApiKeyContext, network: string, hash: string, expiresAt: number | null = null, now = Date.now()) {
  const existing = paymentRow(hash);
  if (existing && existing.workspace_id !== key.workspaceId) return;
  if (!existing) {
    run(
      "INSERT INTO payments (id, workspace_id, mode, network, status, key_id, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'submitted', ?, ?, ?, ?)",
      hash,
      key.workspaceId,
      key.mode,
      network,
      key.id,
      expiresAt ?? now + UNBOUNDED_EXPIRY_MS,
      now,
      now,
    );
  } else if (existing.status === 'created') {
    run("UPDATE payments SET status = 'submitted', updated_at = ? WHERE id = ?", now, hash);
  }
  void settle(hash).catch(() => undefined);
}

/** How long past its time bound a transaction may still show up (Horizon ingests a few seconds behind). */
const EXPIRY_GRACE_MS = 2 * 60_000;

/**
 * Looks a payment up on Horizon and moves it to its final state if it has one.
 * Each final state is written once: the UPDATE only applies to a row still open,
 * so two checks racing each other can't both announce it.
 */
export async function settle(hash: string, now = Date.now()): Promise<PaymentStatus | null> {
  const row = paymentRow(hash);
  if (!row || ['succeeded', 'failed', 'expired'].includes(row.status)) return row?.status ?? null;
  run('UPDATE payments SET checked_at = ? WHERE id = ?', now, hash);
  let tx: Awaited<ReturnType<typeof getTransaction>>;
  try {
    tx = await getTransaction(row.network, hash);
  } catch (error) {
    if (error instanceof PappusError && error.code === 'NOT_FOUND') {
      // Not in a ledger. Once its time bounds pass, it never will be.
      if (row.expires_at && now > row.expires_at + EXPIRY_GRACE_MS) {
        const done = run("UPDATE payments SET status = 'expired', updated_at = ? WHERE id = ? AND status IN ('created', 'submitted')", now, hash);
        if (Number(done.changes) === 1) emit(row.workspace_id, row.mode, 'payment.expired', paymentJson(paymentRow(hash)!));
        return 'expired';
      }
      return row.status;
    }
    throw error;
  }
  // Only a ledger's verdict is final; anything else is checked again later.
  if (typeof tx.successful !== 'boolean') return row.status;
  const p = tx.payment;
  const status: PaymentStatus = tx.successful && (!p || p.outcome === 'settled') ? 'succeeded' : 'failed';
  const done = run(
    `UPDATE payments SET status = ?, delivered = ?, result_code = ?, ledger = ?, updated_at = ?,
       source = COALESCE(source, ?), destination = COALESCE(destination, ?), from_code = COALESCE(from_code, ?), to_code = COALESCE(to_code, ?),
       amount = COALESCE(amount, ?), dest_min = COALESCE(dest_min, ?)
     WHERE id = ? AND status IN ('created', 'submitted')`,
    status,
    p?.delivered ?? null,
    p?.resultCode ?? (tx.successful ? null : 'failed'),
    tx.ledger ?? null,
    now,
    p?.from ?? null,
    p?.to ?? null,
    p?.sent.asset ?? null,
    p?.floor.asset ?? null,
    p?.sent.amount ?? null,
    p?.floor.amount ?? null,
    hash,
  );
  if (Number(done.changes) === 1) emit(row.workspace_id, row.mode, status === 'succeeded' ? 'payment.succeeded' : 'payment.failed', paymentJson(paymentRow(hash)!));
  return status;
}

export function listPayments(workspaceId: string, mode: Mode, options: { status?: string; before?: string; limit?: number } = {}) {
  const limit = Math.min(Math.max(Number(options.limit ?? 25) || 25, 1), 100);
  const where = ['workspace_id = ?', 'mode = ?'];
  const params: Array<string | number> = [workspaceId, mode];
  if (options.status) where.push('status = ?'), params.push(options.status);
  if (options.before) {
    const at = paymentRow(options.before)?.created_at;
    if (at) where.push('(created_at < ? OR (created_at = ? AND id < ?))'), params.push(at, at, options.before);
  }
  const rows = all<PaymentRow>(`SELECT * FROM payments WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ?`, ...params, limit + 1);
  return { data: rows.slice(0, limit).map(paymentJson), hasMore: rows.length > limit };
}

export function getPayment(workspaceId: string, id: string, mode?: Mode) {
  const row = paymentRow(id);
  if (!row || row.workspace_id !== workspaceId || (mode && row.mode !== mode)) throw new PappusError('NOT_FOUND', `no payment ${id} in this workspace`, 404);
  return paymentJson(row);
}

// --- Account, deposit and grant events ------------------------------------------------

const CALL_EVENTS: Record<string, string> = {
  transfer: 'transfer.succeeded',
  add_agent: 'agent.added',
  remove_agent: 'agent.removed',
  revoke_all: 'agent.revoked_all',
  rotate_owner: 'account.owner_rotated',
  set_swaps: 'account.swaps_set',
  swap: 'swap.succeeded',
};

/** Contract refusals of an agent's transfer, which the owner wants to hear about. */
export const AGENT_REFUSALS = new Set([
  'UNKNOWN_AGENT', 'AGENT_EXPIRED', 'TOKEN_NOT_ALLOWED', 'LIMIT_EXCEEDED', 'AGENT_REVOKED', 'RECIPIENT_NOT_ALLOWED', 'PER_TX_LIMIT_EXCEEDED', 'NOT_OWN_FUNDS', 'POOL_NOT_ALLOWED',
]);

export function trackAccountCall(key: ApiKeyContext, account: string, result: { hash: string; network: string; function?: string; explorer?: string }) {
  const type = CALL_EVENTS[result.function ?? ''];
  if (type) emit(key.workspaceId, key.mode, type, { account, network: result.network, hash: result.hash, function: result.function, explorer: result.explorer });
}

export function trackAgentRefusal(key: ApiKeyContext, account: string, error: PappusError) {
  if (!AGENT_REFUSALS.has(error.code)) return;
  emit(key.workspaceId, key.mode, 'agent.refused', { account, code: error.code, message: error.message, details: error.details ?? null });
}

export function trackAccountCreated(key: ApiKeyContext, result: Record<string, unknown>) {
  emit(key.workspaceId, key.mode, 'account.created', result);
}

export function trackDeposit(key: ApiKeyContext, result: Record<string, unknown>) {
  emit(key.workspaceId, key.mode, 'deposit.completed', result);
}

export function trackGrant(key: ApiKeyContext, grant: { id: string; label?: string; requestExpiresAt?: string }, now = Date.now()) {
  run(
    "INSERT OR IGNORE INTO grant_watch (id, workspace_id, mode, status, label, expires_at, created_at, updated_at) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?)",
    grant.id,
    key.workspaceId,
    key.mode,
    grant.label ?? null,
    Date.parse(grant.requestExpiresAt ?? '') || now + DAY_MS,
    now,
    now,
  );
}

async function checkGrants(now = Date.now()) {
  const pending = all<{ id: string; workspace_id: string; mode: Mode }>("SELECT id, workspace_id, mode FROM grant_watch WHERE status = 'pending' LIMIT 50");
  for (const g of pending) {
    try {
      const grant = await getGrant(g.id, { now });
      if (grant.status === 'pending') continue;
      run('UPDATE grant_watch SET status = ?, updated_at = ? WHERE id = ?', grant.status, now, g.id);
      if (grant.status === 'approved' || grant.status === 'changed') emit(g.workspace_id, g.mode, 'grant.approved', grant);
      else if (grant.status === 'expired') emit(g.workspace_id, g.mode, 'grant.expired', grant);
    } catch (error) {
      if (error instanceof PappusError && error.status < 500) run("UPDATE grant_watch SET status = 'invalid', updated_at = ? WHERE id = ?", now, g.id);
    }
  }
}

async function checkPayments(now = Date.now()) {
  // Least recently checked first, so a few payments that never land can't crowd out the rest.
  const open = all<{ id: string }>("SELECT id FROM payments WHERE status IN ('created', 'submitted') ORDER BY checked_at LIMIT 40");
  for (const p of open) await settle(p.id, now).catch(() => undefined);
}

/**
 * Deletes what's past its retention: logs after 14 days, events and deliveries after 30, idempotency
 * records after 24 hours, and cash-outs started without a key 30 days after their last change.
 */
export function sweep(now = Date.now()) {
  run('DELETE FROM request_log WHERE at < ?', now - LOG_DAYS * DAY_MS);
  run('DELETE FROM events WHERE created_at < ?', now - EVENT_DAYS * DAY_MS);
  run('DELETE FROM idempotency WHERE created_at < ?', now - DAY_MS);
  run('UPDATE cashouts SET token = NULL WHERE token IS NOT NULL AND token_expires_at < ?', now);
  run('DELETE FROM cashouts WHERE workspace_id IS NULL AND updated_at < ?', now - EVENT_DAYS * DAY_MS);
  run("DELETE FROM grant_watch WHERE status != 'pending' AND updated_at < ?", now - EVENT_DAYS * DAY_MS);
  run('DELETE FROM usage_daily WHERE day < ?', new Date(now - 400 * DAY_MS).toISOString().slice(0, 10));
  sweepSessions(now);
}

// --- Overview ---------------------------------------------------------------------------

export function overview(workspaceId: string, mode: Mode, now = Date.now()) {
  const since = now - DAY_MS;
  const req = get<{ n: number; failed: number; p50: number | null }>(
    'SELECT COUNT(*) AS n, SUM(status >= 400) AS failed, AVG(duration_ms) AS p50 FROM request_log WHERE workspace_id = ? AND mode = ? AND at > ?',
    workspaceId,
    mode,
    since,
  );
  const pay = all<{ status: PaymentStatus; n: number }>(
    'SELECT status, COUNT(*) AS n FROM payments WHERE workspace_id = ? AND mode = ? AND created_at > ? GROUP BY status',
    workspaceId,
    mode,
    now - 30 * DAY_MS,
  );
  const hooks = get<{ ok: number; failed: number; pending: number }>(
    `SELECT SUM(d.status = 'succeeded') AS ok, SUM(d.status = 'failed') AS failed, SUM(d.status = 'pending') AS pending
       FROM deliveries d JOIN events e ON e.id = d.event_id WHERE e.workspace_id = ? AND e.mode = ? AND d.created_at > ?`,
    workspaceId,
    mode,
    now - 7 * DAY_MS,
  );
  const payments = Object.fromEntries(pay.map((p) => [p.status, p.n]));
  return {
    mode,
    requests24h: { total: req?.n ?? 0, failed: req?.failed ?? 0, avgMs: req?.p50 ? Math.round(req.p50) : null },
    payments30d: { succeeded: payments.succeeded ?? 0, failed: payments.failed ?? 0, expired: payments.expired ?? 0, open: (payments.created ?? 0) + (payments.submitted ?? 0) },
    webhooks7d: { succeeded: hooks?.ok ?? 0, failed: hooks?.failed ?? 0, pending: hooks?.pending ?? 0 },
    usage: usage(workspaceId, mode, 14, now).daily,
    keys: get<{ n: number }>('SELECT COUNT(*) AS n FROM api_keys WHERE workspace_id = ? AND mode = ? AND revoked_at IS NULL', workspaceId, mode)?.n ?? 0,
    endpoints: get<{ n: number }>('SELECT COUNT(*) AS n FROM webhook_endpoints WHERE workspace_id = ? AND mode = ?', workspaceId, mode)?.n ?? 0,
  };
}

// --- Background loop --------------------------------------------------------------------

let loops: NodeJS.Timeout[] = [];

export function startWatchers() {
  if (loops.length) return;
  const every = (ms: number, task: () => Promise<void> | void) => {
    let busy = false;
    const t = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        await task();
      } catch (error) {
        console.error('watcher', error);
      } finally {
        busy = false;
      }
    }, ms);
    t.unref();
    loops.push(t);
  };
  every(10_000, () => checkPayments());
  every(30_000, () => checkGrants());
  every(20_000, () => checkCashouts());
  every(60_000, async () => void (await settleMatured()));
  every(60 * 60_000, async () => void (await renewAccounts()));
  // RedStone publishes USDY on a 0.5% move or every 12 hours; a new record reaches the testnet feed within 10 minutes.
  every(10 * 60_000, async () => void (await mirrorTreasuryPrice()));
  every(60 * 60_000, () => sweep());
  every(6 * 60 * 60_000, () => void snapshotDatabase());
  const first = setTimeout(() => {
    try {
      snapshotDatabase();
    } catch (error) {
      console.error('snapshot', error);
    }
  }, 60_000);
  first.unref();
  loops.push(first);
}

export function stopWatchers() {
  for (const t of loops) clearInterval(t);
  loops = [];
}
