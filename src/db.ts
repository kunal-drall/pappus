// Storage for the developer platform: accounts, API keys, request logs, webhooks
// and the payment ledger. SQLite through node:sqlite, so there is no database
// server and no dependency. One file, on a volume in production
// (PAPPUS_DATA_DIR), in memory for tests (PAPPUS_DB_PATH=:memory:).

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

/** Schema versions, applied in order. Never edit a shipped entry: add a new one. */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    recovery_hash TEXT
  );
  CREATE TABLE passkeys (
    id TEXT PRIMARY KEY,               -- credential id, base64url
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    public_key BLOB NOT NULL,          -- SPKI DER
    alg INTEGER NOT NULL,              -- COSE algorithm
    sign_count INTEGER NOT NULL DEFAULT 0,
    name TEXT NOT NULL,
    transports TEXT,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  );
  CREATE INDEX passkeys_user ON passkeys(user_id);
  CREATE TABLE sessions (
    hash TEXT PRIMARY KEY,             -- sha256 of the cookie value
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    user_agent TEXT
  );
  CREATE INDEX sessions_user ON sessions(user_id);
  CREATE TABLE workspaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE members (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, user_id)
  );
  CREATE TABLE api_keys (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('test', 'live')),
    kind TEXT NOT NULL CHECK (kind IN ('secret', 'publishable')),
    hash TEXT NOT NULL UNIQUE,         -- sha256 of the whole key
    preview TEXT NOT NULL,             -- e.g. sk_test_…a1B2
    allowed_origins TEXT,              -- JSON array, publishable keys only
    created_at INTEGER NOT NULL,
    created_by TEXT,
    last_used_at INTEGER,
    revoked_at INTEGER
  );
  CREATE INDEX api_keys_workspace ON api_keys(workspace_id);
  CREATE TABLE request_log (
    id TEXT PRIMARY KEY,               -- the x-request-id
    workspace_id TEXT NOT NULL,
    key_id TEXT NOT NULL,
    mode TEXT NOT NULL,
    method TEXT NOT NULL,
    path TEXT NOT NULL,
    route TEXT NOT NULL,
    status INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    error_code TEXT,
    ip TEXT,
    origin TEXT,
    request_body TEXT,
    response_body TEXT,
    at INTEGER NOT NULL
  );
  CREATE INDEX request_log_workspace ON request_log(workspace_id, mode, at DESC);
  CREATE TABLE usage_daily (
    workspace_id TEXT NOT NULL,
    mode TEXT NOT NULL,
    day TEXT NOT NULL,                 -- YYYY-MM-DD, UTC
    route TEXT NOT NULL,
    requests INTEGER NOT NULL DEFAULT 0,
    errors INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (workspace_id, mode, day, route)
  );
  CREATE TABLE webhook_endpoints (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    mode TEXT NOT NULL,
    url TEXT NOT NULL,
    description TEXT,
    events TEXT NOT NULL,              -- JSON array of event types, or ["*"]
    secret TEXT NOT NULL,              -- sealed with the data key
    previous_secret TEXT,              -- still signs for 24 h after a rotation
    previous_expires_at INTEGER,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    disabled_reason TEXT
  );
  CREATE INDEX webhook_endpoints_workspace ON webhook_endpoints(workspace_id, mode);
  CREATE TABLE events (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    mode TEXT NOT NULL,
    type TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX events_workspace ON events(workspace_id, mode, created_at DESC);
  CREATE TABLE deliveries (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    endpoint_id TEXT NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER,
    last_status INTEGER,
    last_error TEXT,
    last_duration_ms INTEGER,
    last_response TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX deliveries_due ON deliveries(status, next_attempt_at);
  CREATE INDEX deliveries_endpoint ON deliveries(endpoint_id, created_at DESC);
  CREATE TABLE payments (
    id TEXT PRIMARY KEY,               -- the Stellar transaction hash
    workspace_id TEXT NOT NULL,
    mode TEXT NOT NULL,
    network TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('created', 'submitted', 'succeeded', 'failed', 'expired')),
    source TEXT,
    destination TEXT,
    from_code TEXT,
    to_code TEXT,
    amount TEXT,
    dest_min TEXT,
    expected_out TEXT,
    delivered TEXT,
    result_code TEXT,
    ledger INTEGER,
    expires_at INTEGER,
    key_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX payments_workspace ON payments(workspace_id, mode, created_at DESC);
  CREATE INDEX payments_open ON payments(status);
  CREATE TABLE grant_watch (
    id TEXT PRIMARY KEY,               -- the grant id (g1. token)
    workspace_id TEXT NOT NULL,
    mode TEXT NOT NULL,
    status TEXT NOT NULL,
    label TEXT,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX grant_watch_status ON grant_watch(status);
  CREATE TABLE idempotency (
    scope TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL,
    status INTEGER NOT NULL,
    body TEXT NOT NULL,
    headers TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  `,
  `
  CREATE TABLE cashouts (
    id TEXT PRIMARY KEY,               -- co_…; unguessable, so it can be polled without a key
    workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
    mode TEXT,
    network TEXT NOT NULL,
    anchor TEXT NOT NULL,              -- id in the anchor directory (src/cashout.ts)
    account TEXT NOT NULL,             -- the payer's Stellar account
    asset TEXT NOT NULL,
    amount TEXT,
    anchor_tx_id TEXT NOT NULL,        -- the anchor's SEP-24 transaction id
    status TEXT NOT NULL,
    anchor_status TEXT NOT NULL,
    detail TEXT,                       -- JSON: the fields of the anchor's transaction Pappus keeps
    token TEXT,                        -- the anchor's SEP-10 session, sealed; cleared when done or expired
    token_expires_at INTEGER,
    payment_hash TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    checked_at INTEGER
  );
  CREATE INDEX cashouts_workspace ON cashouts(workspace_id, mode, created_at);
  CREATE INDEX cashouts_open ON cashouts(status, checked_at);
  `,
  // 3: payment links, and which link a payment came through.
  `
  CREATE TABLE payment_links (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    mode TEXT NOT NULL,
    network TEXT NOT NULL,
    label TEXT NOT NULL,
    description TEXT,
    to_code TEXT NOT NULL,             -- the coin the merchant receives
    amount TEXT NOT NULL,              -- the price: the least the merchant receives, in to_code
    destination TEXT NOT NULL,
    memo TEXT,
    return_url TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX payment_links_workspace ON payment_links(workspace_id, mode, created_at);
  ALTER TABLE payments ADD COLUMN link_id TEXT;
  CREATE INDEX payments_link ON payments(link_id, status) WHERE link_id IS NOT NULL;
  `,
  // When the watcher last looked at an open payment, so it works through all of them in turn.
  `
  ALTER TABLE payments ADD COLUMN checked_at INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX payments_unsettled ON payments(checked_at) WHERE status IN ('created', 'submitted');
  `,
  // 5: Pappus Accounts the relayer created or carried calls for, so src/renew.ts keeps
  // them from being archived. Seeded from the account events already recorded.
  `
  CREATE TABLE accounts (
    network TEXT NOT NULL,
    address TEXT NOT NULL,
    first_seen INTEGER NOT NULL,
    last_used INTEGER NOT NULL,
    checked_at INTEGER NOT NULL DEFAULT 0, -- when the keeper last read its TTL
    PRIMARY KEY (network, address)
  );
  CREATE INDEX accounts_checked ON accounts(network, checked_at);
  INSERT OR IGNORE INTO accounts (network, address, first_seen, last_used, checked_at)
    SELECT json_extract(data, '$.network'), json_extract(data, '$.address'), MIN(created_at), MAX(created_at), 0
    FROM events
    WHERE type = 'account.created' AND json_valid(data)
      AND json_extract(data, '$.network') IS NOT NULL AND json_extract(data, '$.address') IS NOT NULL
    GROUP BY 1, 2;
  INSERT OR IGNORE INTO accounts (network, address, first_seen, last_used, checked_at)
    SELECT json_extract(data, '$.network'), json_extract(data, '$.account'), MIN(created_at), MAX(created_at), 0
    FROM events
    WHERE type IN ('transfer.succeeded', 'agent.added', 'agent.removed', 'agent.revoked_all', 'account.owner_rotated') AND json_valid(data)
      AND json_extract(data, '$.network') IS NOT NULL AND json_extract(data, '$.account') IS NOT NULL
    GROUP BY 1, 2;
  `,
];

export type Database = DatabaseSync;

let current: DatabaseSync | null = null;
let currentPath: string | null = null;

/** Opens (or creates) a database file and brings its schema up to date. */
export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  // WAL lets the webhook worker read while a request writes. Some filesystems
  // (exFAT, network mounts) can't do it; SQLite then keeps its default journal.
  try {
    db.exec('PRAGMA journal_mode = WAL');
  } catch {
    // keep the default journal
  }
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
  migrate(db);
  return db;
}

function migrate(db: DatabaseSync) {
  const version = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  for (let v = version; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}

function defaultPath(): string {
  if (process.env.PAPPUS_DB_PATH) return process.env.PAPPUS_DB_PATH;
  const dir = process.env.PAPPUS_DATA_DIR ?? fileURLToPath(new URL('../data/', import.meta.url));
  mkdirSync(dir, { recursive: true });
  return join(dir, 'pappus.db');
}

/** The process's database, opened on first use. */
export function db(): DatabaseSync {
  if (!current) {
    currentPath = defaultPath();
    current = openDatabase(currentPath);
  }
  return current;
}

/** Replaces the process's database (tests use a fresh in-memory one). */
export function useDatabase(next: DatabaseSync, path: string | null = null): DatabaseSync {
  current = next;
  currentPath = path;
  return next;
}

export function closeDatabase() {
  current?.close();
  current = null;
  currentPath = null;
}

// --- Snapshots -------------------------------------------------------------------------

const SNAPSHOT_KEEP = 7;
const SNAPSHOT_NAME = /^pappus-\d{4}-\d{2}-\d{2}\.db$/;

function snapshotDir(): string | null {
  if (!currentPath || currentPath === ':memory:') return null;
  return join(dirname(currentPath), 'backups');
}

/**
 * Copies the database to backups/pappus-YYYY-MM-DD.db beside it, once a day, and
 * keeps the newest seven. VACUUM INTO writes a consistent copy while requests go on.
 * Returns the new file, or null when today's copy exists or the database is in memory.
 */
export function snapshotDatabase(now = Date.now()): string | null {
  const dir = snapshotDir();
  if (!dir) return null;
  mkdirSync(dir, { recursive: true });
  const target = join(dir, `pappus-${new Date(now).toISOString().slice(0, 10)}.db`);
  if (existsSync(target)) return null;
  const partial = `${target}.partial`;
  rmSync(partial, { force: true });
  db().exec(`VACUUM INTO '${partial.replaceAll("'", "''")}'`);
  renameSync(partial, target);
  const old = readdirSync(dir).filter((f) => SNAPSHOT_NAME.test(f)).sort().reverse().slice(SNAPSHOT_KEEP);
  for (const f of old) rmSync(join(dir, f), { force: true });
  return target;
}

/** The newest snapshot's time and size, or null when there is none. */
export function latestSnapshot(): { at: number; bytes: number; count: number } | null {
  const dir = snapshotDir();
  if (!dir || !existsSync(dir)) return null;
  const files = readdirSync(dir).filter((f) => SNAPSHOT_NAME.test(f)).sort();
  const newest = files.at(-1);
  if (!newest) return null;
  const stat = statSync(join(dir, newest));
  return { at: stat.mtimeMs, bytes: stat.size, count: files.length };
}

/** Runs `task` in a transaction. node:sqlite is synchronous, so `task` must be too. */
export function transaction<T>(task: () => T): T {
  const d = db();
  d.exec('BEGIN IMMEDIATE');
  try {
    const result = task();
    d.exec('COMMIT');
    return result;
  } catch (error) {
    d.exec('ROLLBACK');
    throw error;
  }
}

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** Random base62 text: 22 characters carry about 131 bits. */
export function randomId(length = 22): string {
  const bytes = randomBytes(length * 2);
  let out = '';
  for (let i = 0; i < bytes.length && out.length < length; i++) {
    // 248 = 4 * 62: rejecting higher bytes keeps every character equally likely.
    if (bytes[i] < 248) out += ALPHABET[bytes[i] % 62];
  }
  return out.length === length ? out : out + randomId(length - out.length);
}

/** A prefixed id, e.g. `evt_3kTq…`. */
export const newId = (prefix: string, length = 22) => `${prefix}_${randomId(length)}`;

/** Rows from node:sqlite have a null prototype; this gives them a type. */
export function all<T>(sql: string, ...params: Array<string | number | bigint | null | Uint8Array>): T[] {
  return db().prepare(sql).all(...params) as T[];
}

export function get<T>(sql: string, ...params: Array<string | number | bigint | null | Uint8Array>): T | undefined {
  return db().prepare(sql).get(...params) as T | undefined;
}

export function run(sql: string, ...params: Array<string | number | bigint | null | Uint8Array>) {
  return db().prepare(sql).run(...params);
}
