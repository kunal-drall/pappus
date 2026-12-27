// API keys. A secret key (sk_test_… / sk_live_…) is for servers. A publishable key
// (pk_…) is safe in a web page: it can quote, build and submit payments, which
// need the payer's own signature anyway, and can be pinned to the sites allowed
// to use it. Keys are shown once and stored as SHA-256 hashes.

import { createHash } from 'node:crypto';
import { all, get, newId, randomId, run } from './db.ts';
import { PappusError } from './errors.ts';
import { isMode, type ApiKeyContext, type Mode } from './context.ts';

export type KeyKind = 'secret' | 'publishable';

const KEY_PATTERN = /^(sk|pk)_(test|live)_[0-9A-Za-z]{32}$/;
const MAX_KEYS = 25;

const hashKey = (key: string) => createHash('sha256').update(key).digest('hex');

interface KeyRow {
  id: string;
  workspace_id: string;
  name: string;
  mode: Mode;
  kind: KeyKind;
  preview: string;
  allowed_origins: string | null;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

const iso = (ms: number | null) => (ms ? new Date(ms).toISOString() : null);

export function keyJson(row: KeyRow) {
  return {
    id: row.id,
    name: row.name,
    mode: row.mode,
    kind: row.kind,
    preview: row.preview,
    allowedOrigins: row.allowed_origins ? (JSON.parse(row.allowed_origins) as string[]) : [],
    createdAt: iso(row.created_at),
    lastUsedAt: iso(row.last_used_at),
    revokedAt: iso(row.revoked_at),
  };
}

function parseOrigins(value: unknown, kind: KeyKind): string[] {
  if (value === undefined || value === null) return [];
  if (kind !== 'publishable') throw new PappusError('INVALID_KEY_OPTIONS', 'allowedOrigins applies to publishable keys only');
  const list = Array.isArray(value) ? value : String(value).split(/[\s,]+/);
  const origins = list.map((o) => String(o).trim()).filter(Boolean);
  if (origins.length > 20) throw new PappusError('INVALID_KEY_OPTIONS', 'at most 20 allowed origins');
  return origins.map((o) => {
    let url: URL;
    try {
      url = new URL(o);
    } catch {
      throw new PappusError('INVALID_KEY_OPTIONS', `${o} is not an origin such as https://shop.example`);
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.pathname !== '/' || url.search || url.hash || url.username) {
      throw new PappusError('INVALID_KEY_OPTIONS', `${o} is not an origin such as https://shop.example`);
    }
    return url.origin;
  });
}

/** Makes a key. The secret is in the answer only this once. */
export function createKey(
  workspaceId: string,
  input: { name?: unknown; mode?: unknown; kind?: unknown; allowedOrigins?: unknown },
  createdBy: string | null,
) {
  const mode = input.mode ?? 'test';
  const kind = input.kind ?? 'secret';
  if (!isMode(mode)) throw new PappusError('INVALID_KEY_OPTIONS', 'mode must be "test" or "live"');
  if (kind !== 'secret' && kind !== 'publishable') throw new PappusError('INVALID_KEY_OPTIONS', 'kind must be "secret" or "publishable"');
  const name = typeof input.name === 'string' && input.name.trim() ? input.name.replace(/\s+/g, ' ').trim().slice(0, 60) : `${mode === 'live' ? 'Live' : 'Test'} ${kind} key`;
  const origins = parseOrigins(input.allowedOrigins, kind);
  const active = get<{ n: number }>('SELECT COUNT(*) AS n FROM api_keys WHERE workspace_id = ? AND revoked_at IS NULL', workspaceId)?.n ?? 0;
  if (active >= MAX_KEYS) throw new PappusError('TOO_MANY_KEYS', `a workspace can have ${MAX_KEYS} active keys; revoke one first`, 409);

  const secret = `${kind === 'secret' ? 'sk' : 'pk'}_${mode}_${randomId(32)}`;
  const id = newId('key', 16);
  const now = Date.now();
  // Publishable keys are meant to be seen, so their preview is the whole key.
  const preview = kind === 'publishable' ? secret : `${secret.slice(0, 8)}…${secret.slice(-4)}`;
  run(
    'INSERT INTO api_keys (id, workspace_id, name, mode, kind, hash, preview, allowed_origins, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    id,
    workspaceId,
    name,
    mode,
    kind,
    hashKey(secret),
    preview,
    origins.length ? JSON.stringify(origins) : null,
    now,
    createdBy,
  );
  return { key: keyJson(get<KeyRow>('SELECT * FROM api_keys WHERE id = ?', id)!), secret };
}

export function listKeys(workspaceId: string, mode?: Mode) {
  const rows = mode
    ? all<KeyRow>('SELECT * FROM api_keys WHERE workspace_id = ? AND mode = ? ORDER BY revoked_at IS NOT NULL, created_at DESC', workspaceId, mode)
    : all<KeyRow>('SELECT * FROM api_keys WHERE workspace_id = ? ORDER BY revoked_at IS NOT NULL, created_at DESC', workspaceId);
  return rows.map(keyJson);
}

function ownKey(workspaceId: string, id: string): KeyRow {
  const row = get<KeyRow>('SELECT * FROM api_keys WHERE id = ? AND workspace_id = ?', id, workspaceId);
  if (!row) throw new PappusError('NOT_FOUND', 'no such key', 404);
  return row;
}

export function revokeKey(workspaceId: string, id: string) {
  const row = ownKey(workspaceId, id);
  if (!row.revoked_at) run('UPDATE api_keys SET revoked_at = ? WHERE id = ?', Date.now(), id);
  return keyJson(ownKey(workspaceId, id));
}

/** Replaces a key with a new one of the same name, mode and kind, and revokes the old one. */
export function rollKey(workspaceId: string, id: string, createdBy: string | null) {
  const row = ownKey(workspaceId, id);
  if (row.revoked_at) throw new PappusError('API_KEY_REVOKED', 'this key is already revoked; create a new one', 409);
  run('UPDATE api_keys SET revoked_at = ? WHERE id = ?', Date.now(), id);
  return createKey(
    workspaceId,
    { name: row.name, mode: row.mode, kind: row.kind, allowedOrigins: row.allowed_origins ? JSON.parse(row.allowed_origins) : undefined },
    createdBy,
  );
}

export function updateKey(workspaceId: string, id: string, input: { name?: unknown; allowedOrigins?: unknown }) {
  const row = ownKey(workspaceId, id);
  if (input.name !== undefined) {
    const name = typeof input.name === 'string' ? input.name.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
    if (!name) throw new PappusError('INVALID_NAME', 'name must be 1 to 60 characters');
    run('UPDATE api_keys SET name = ? WHERE id = ?', name, id);
  }
  if (input.allowedOrigins !== undefined) {
    const origins = parseOrigins(input.allowedOrigins, row.kind);
    run('UPDATE api_keys SET allowed_origins = ? WHERE id = ?', origins.length ? JSON.stringify(origins) : null, id);
  }
  return keyJson(ownKey(workspaceId, id));
}

/**
 * The key in an Authorization header, or null when there is none. A header that
 * is present but wrong is an error, never a silent fall back to keyless access.
 */
export function authenticateKey(header: string | string[] | undefined, origin: string | null, now = Date.now()): ApiKeyContext | null {
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(value.trim());
  if (!match) throw new PappusError('INVALID_API_KEY', 'send the key as "Authorization: Bearer <key>"', 401);
  const key = match[1];
  if (!KEY_PATTERN.test(key)) {
    throw new PappusError('INVALID_API_KEY', 'that is not a Pappus API key; keys start with sk_test_, sk_live_, pk_test_ or pk_live_', 401);
  }
  const row = get<KeyRow>('SELECT * FROM api_keys WHERE hash = ?', hashKey(key));
  if (!row) throw new PappusError('INVALID_API_KEY', 'no such API key; check for a typo or create one in the console', 401);
  if (row.revoked_at) throw new PappusError('API_KEY_REVOKED', 'this API key was revoked; use another key from the console', 401);
  if (row.kind === 'publishable' && row.allowed_origins) {
    const allowed = JSON.parse(row.allowed_origins) as string[];
    if (!origin || !allowed.includes(origin)) {
      throw new PappusError('ORIGIN_NOT_ALLOWED', `this publishable key is limited to ${allowed.join(', ')}`, 403);
    }
  }
  if (!row.last_used_at || now - row.last_used_at > 60_000) run('UPDATE api_keys SET last_used_at = ? WHERE id = ?', now, row.id);
  return { id: row.id, workspaceId: row.workspace_id, mode: row.mode, kind: row.kind };
}
