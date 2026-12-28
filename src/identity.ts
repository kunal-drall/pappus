// Developer accounts for the console. A developer signs in with a passkey: there
// are no passwords to leak and no email provider in the loop. Each developer
// gets a workspace that owns their API keys, webhooks and logs. A one-time
// recovery code covers a lost device.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { all, get, newId, run, transaction } from './db.ts';
import { PappusError } from './errors.ts';
import type { RequestContext, SessionContext } from './context.ts';
import { COSE_ALGS, verifyAssertion, verifyRegistration } from './webauthn.ts';
import { createKey } from './apikeys.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
export const SESSION_DAYS = 30;
const CHALLENGE_MS = 5 * 60 * 1000;
const MAX_PASSKEYS = 10;

const sha256hex = (value: string) => createHash('sha256').update(value).digest('hex');

// --- Origins ----------------------------------------------------------------------

const DEFAULT_ORIGINS = ['https://pappus.dev', 'https://www.pappus.dev', 'https://pappus-production.up.railway.app'];

/** Origins allowed to use the console: PAPPUS_ORIGINS, or the defaults, plus any localhost for development. */
export function allowedOrigins(requestOrigin: string | null): string[] {
  const configured = process.env.PAPPUS_ORIGINS?.split(',').map((o) => o.trim()).filter(Boolean) ?? DEFAULT_ORIGINS;
  if (requestOrigin) {
    try {
      const { hostname, protocol } = new URL(requestOrigin);
      // A passkey is bound to its hostname, so one made on localhost can only sign in on localhost.
      if ((hostname === 'localhost' || hostname === '127.0.0.1') && (protocol === 'http:' || protocol === 'https:')) {
        return [...configured, requestOrigin];
      }
    } catch {
      // not a URL; ignored
    }
  }
  return configured;
}

/** Cookie-authenticated writes must come from our own pages: no cross-site form or script can pass this. */
export function checkConsoleOrigin(req: IncomingMessage, ctx: RequestContext) {
  if (req.method === 'GET' || req.method === 'HEAD') return;
  if (!ctx.origin || !allowedOrigins(ctx.origin).includes(ctx.origin)) {
    throw new PappusError('FORBIDDEN_ORIGIN', 'console requests must come from the Pappus console', 403);
  }
  const type = String(req.headers['content-type'] ?? '');
  if (!type.startsWith('application/json')) throw new PappusError('INVALID_JSON', 'console requests must send application/json', 415);
}

// --- Challenges -------------------------------------------------------------------

interface Challenge {
  purpose: 'signup' | 'signin' | 'add-passkey';
  expiresAt: number;
  userId?: string;
  workspaceName?: string;
}

const challenges = new Map<string, Challenge>();

const MAX_CHALLENGES = 20_000;

function issueChallenge(challenge: Omit<Challenge, 'expiresAt'>): string {
  const now = Date.now();
  if (challenges.size >= MAX_CHALLENGES) {
    // Oldest first (a Map keeps insertion order): drop the expired, then the oldest
    // outstanding ones, so a flood of unfinished attempts can't lock everyone out.
    for (const [k, v] of challenges) {
      if (challenges.size < MAX_CHALLENGES && v.expiresAt >= now) break;
      challenges.delete(k);
    }
  }
  const value = randomBytes(32).toString('base64url');
  challenges.set(value, { ...challenge, expiresAt: now + CHALLENGE_MS });
  return value;
}

/** Returns a taker that accepts a challenge once, for one purpose, and records what it was issued with. */
function taker(purpose: Challenge['purpose']) {
  const found: { challenge?: Challenge } = {};
  const take = (value: string) => {
    const c = challenges.get(value);
    if (!c || c.purpose !== purpose || c.expiresAt < Date.now()) return false;
    challenges.delete(value);
    found.challenge = c;
    return true;
  };
  return { take, found };
}

const rpFor = (ctx: RequestContext) => {
  const origin = ctx.origin && allowedOrigins(ctx.origin).includes(ctx.origin) ? ctx.origin : null;
  if (!origin) throw new PappusError('FORBIDDEN_ORIGIN', 'passkeys work only on the Pappus console', 403);
  return { id: new URL(origin).hostname, name: 'Pappus' };
};

const PUB_KEY_PARAMS = Object.values(COSE_ALGS).map((alg) => ({ type: 'public-key', alg }));

// --- Sessions ---------------------------------------------------------------------

const COOKIE_SECURE = '__Host-pappus_session';
const COOKIE_PLAIN = 'pappus_session';

function readCookie(req: IncomingMessage, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

function sessionCookie(ctx: RequestContext, value: string, maxAgeSec: number): string {
  const name = ctx.secure ? COOKIE_SECURE : COOKIE_PLAIN;
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${ctx.secure ? '; Secure' : ''}`;
}

function startSession(ctx: RequestContext, userId: string, workspaceId: string): SessionContext {
  const token = `ps_${randomBytes(32).toString('base64url')}`;
  const hash = sha256hex(token);
  const now = Date.now();
  run(
    'INSERT INTO sessions (hash, user_id, created_at, expires_at, last_seen_at, user_agent) VALUES (?, ?, ?, ?, ?, ?)',
    hash,
    userId,
    now,
    now + SESSION_DAYS * DAY_MS,
    now,
    ctx.userAgent?.slice(0, 200) ?? null,
  );
  ctx.responseHeaders.push(['set-cookie', sessionCookie(ctx, token, SESSION_DAYS * 86_400)]);
  ctx.session = { userId, workspaceId, hash };
  return ctx.session;
}

/** The signed-in developer, from the session cookie, or null. */
export function readSession(req: IncomingMessage, secure = false): SessionContext | null {
  // Over HTTPS only the __Host- cookie counts: a sibling subdomain can set a plain
  // cookie for the domain, and must not be able to plant a session.
  const token = secure ? readCookie(req, COOKIE_SECURE) : (readCookie(req, COOKIE_SECURE) ?? readCookie(req, COOKIE_PLAIN));
  if (!token || !token.startsWith('ps_') || token.length > 100) return null;
  const hash = sha256hex(token);
  const row = get<{ user_id: string; expires_at: number; last_seen_at: number }>(
    'SELECT user_id, expires_at, last_seen_at FROM sessions WHERE hash = ?',
    hash,
  );
  const now = Date.now();
  if (!row || row.expires_at < now) return null;
  const member = get<{ workspace_id: string }>('SELECT workspace_id FROM members WHERE user_id = ? ORDER BY created_at LIMIT 1', row.user_id);
  if (!member) return null;
  if (now - row.last_seen_at > 60_000) run('UPDATE sessions SET last_seen_at = ? WHERE hash = ?', now, hash);
  return { userId: row.user_id, workspaceId: member.workspace_id, hash };
}

export function requireSession(ctx: RequestContext): SessionContext {
  if (!ctx.session) throw new PappusError('UNAUTHENTICATED', 'sign in to the console first', 401);
  return ctx.session;
}

// --- Recovery codes ---------------------------------------------------------------

// Crockford base32 without I, L, O and U: 20 characters carry 100 bits.
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function newRecoveryCode(): { code: string; hash: string } {
  const bytes = randomBytes(20);
  const chars = Array.from(bytes, (b) => CODE_ALPHABET[b & 31]).join('');
  const code = chars.match(/.{5}/g)!.join('-');
  return { code, hash: sha256hex(normalizeCode(code)) };
}

const normalizeCode = (code: string) => code.toUpperCase().replace(/[^0-9A-Z]/g, '');

// --- Serialization ----------------------------------------------------------------

const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);

interface PasskeyRow {
  id: string;
  user_id: string;
  public_key: Uint8Array;
  alg: number;
  sign_count: number;
  name: string;
  created_at: number;
  last_used_at: number | null;
}

function sessionJson(session: SessionContext) {
  const workspace = get<{ id: string; name: string; created_at: number }>('SELECT id, name, created_at FROM workspaces WHERE id = ?', session.workspaceId);
  const passkeys = all<PasskeyRow>('SELECT * FROM passkeys WHERE user_id = ? ORDER BY created_at', session.userId);
  const user = get<{ id: string; created_at: number; recovery_hash: string | null }>('SELECT * FROM users WHERE id = ?', session.userId);
  return {
    user: { id: session.userId, createdAt: iso(user?.created_at), hasRecoveryCode: Boolean(user?.recovery_hash) },
    workspace: workspace ? { id: workspace.id, name: workspace.name, createdAt: iso(workspace.created_at) } : null,
    passkeys: passkeys.map((p) => ({ id: p.id, name: p.name, createdAt: iso(p.created_at), lastUsedAt: iso(p.last_used_at) })),
  };
}

// --- Handlers -----------------------------------------------------------------------

const cleanName = (value: unknown, fallback: string, max = 60) => {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string') throw new PappusError('INVALID_NAME', 'name must be text');
  const name = value.replace(/\s+/g, ' ').trim();
  if (name.length === 0 || name.length > max) throw new PappusError('INVALID_NAME', `name must be 1 to ${max} characters`);
  return name;
};

function passkeyName(ctx: RequestContext, given: unknown): string {
  if (given) return cleanName(given, 'Passkey', 40);
  const ua = ctx.userAgent ?? '';
  const device = /iPhone|iPad/.test(ua) ? 'iPhone or iPad' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : 'Passkey';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  return browser ? `${device}, ${browser}` : device;
}

/** Step 1 of sign-up: options for navigator.credentials.create(). */
export function signupOptions(body: Record<string, unknown>, ctx: RequestContext) {
  const workspaceName = cleanName(body.workspaceName, 'My workspace');
  const userId = newId('usr');
  const challenge = issueChallenge({ purpose: 'signup', userId, workspaceName });
  return {
    publicKey: {
      challenge,
      rp: rpFor(ctx),
      user: { id: Buffer.from(userId).toString('base64url'), name: workspaceName, displayName: workspaceName },
      pubKeyCredParams: PUB_KEY_PARAMS,
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
      attestation: 'none',
      timeout: CHALLENGE_MS,
    },
  };
}

/** Step 2 of sign-up: stores the passkey, makes the workspace and its first test key, and signs in. */
export function signupVerify(body: Record<string, unknown>, ctx: RequestContext) {
  const credential = (body.credential ?? {}) as Record<string, unknown>;
  const response = (credential.response ?? {}) as Record<string, unknown>;
  const { take, found } = taker('signup');
  const reg = verifyRegistration({ id: credential.id, ...response }, { takeChallenge: take, origins: allowedOrigins(ctx.origin) });
  const { userId, workspaceName } = found.challenge as Required<Pick<Challenge, 'userId' | 'workspaceName'>>;
  if (get('SELECT id FROM passkeys WHERE id = ?', reg.credentialId)) {
    throw new PappusError('PASSKEY_EXISTS', 'this passkey is already registered; sign in with it instead', 409);
  }
  const now = Date.now();
  const recovery = newRecoveryCode();
  const workspaceId = newId('ws');
  const transports = Array.isArray(response.transports) ? JSON.stringify(response.transports.filter((t) => typeof t === 'string').slice(0, 6)) : null;
  const firstKey = transaction(() => {
    run('INSERT INTO users (id, created_at, recovery_hash) VALUES (?, ?, ?)', userId, now, recovery.hash);
    run(
      'INSERT INTO passkeys (id, user_id, public_key, alg, sign_count, name, transports, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      reg.credentialId,
      userId,
      reg.publicKey,
      reg.alg,
      reg.signCount,
      passkeyName(ctx, body.passkeyName),
      transports,
      now,
    );
    run('INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, ?)', workspaceId, workspaceName, now);
    run('INSERT INTO members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)', workspaceId, userId, 'owner', now);
    return createKey(workspaceId, { name: 'Default test key', mode: 'test', kind: 'secret' }, userId);
  });
  const session = startSession(ctx, userId, workspaceId);
  return { ...sessionJson(session), recoveryCode: recovery.code, firstKey };
}

/** Step 1 of sign-in: options for navigator.credentials.get(), letting the browser offer any Pappus passkey. */
export function signinOptions(_body: Record<string, unknown>, ctx: RequestContext) {
  return {
    publicKey: {
      challenge: issueChallenge({ purpose: 'signin' }),
      rpId: rpFor(ctx).id,
      allowCredentials: [],
      userVerification: 'required',
      timeout: CHALLENGE_MS,
    },
  };
}

export function signinVerify(body: Record<string, unknown>, ctx: RequestContext) {
  const credential = (body.credential ?? {}) as Record<string, unknown>;
  const response = (credential.response ?? {}) as Record<string, unknown>;
  const id = typeof credential.id === 'string' ? credential.id : '';
  const passkey = id ? get<PasskeyRow>('SELECT * FROM passkeys WHERE id = ?', id) : undefined;
  if (!passkey) throw new PappusError('UNKNOWN_PASSKEY', 'this passkey is not registered with Pappus; create an account or use another passkey', 401);
  const { take } = taker('signin');
  const { signCount } = verifyAssertion(response, { publicKey: passkey.public_key, alg: passkey.alg, signCount: passkey.sign_count }, {
    takeChallenge: take,
    origins: allowedOrigins(ctx.origin),
  });
  const now = Date.now();
  run('UPDATE passkeys SET sign_count = ?, last_used_at = ? WHERE id = ?', signCount, now, passkey.id);
  const member = get<{ workspace_id: string }>('SELECT workspace_id FROM members WHERE user_id = ? ORDER BY created_at LIMIT 1', passkey.user_id);
  if (!member) throw new PappusError('UNKNOWN_PASSKEY', 'this passkey has no workspace', 401);
  return sessionJson(startSession(ctx, passkey.user_id, member.workspace_id));
}

/** Signs in with the recovery code, which is then spent; the answer carries its replacement. */
export function recover(body: Record<string, unknown>, ctx: RequestContext) {
  const code = typeof body.code === 'string' ? normalizeCode(body.code) : '';
  if (code.length !== 20) throw new PappusError('INVALID_RECOVERY_CODE', 'a recovery code has 20 letters and digits', 400);
  const hash = sha256hex(code);
  const user = get<{ id: string; recovery_hash: string }>('SELECT id, recovery_hash FROM users WHERE recovery_hash = ?', hash);
  if (!user || !timingSafeEqual(Buffer.from(user.recovery_hash), Buffer.from(hash))) {
    throw new PappusError('INVALID_RECOVERY_CODE', 'that recovery code is not valid', 401);
  }
  const next = newRecoveryCode();
  run('UPDATE users SET recovery_hash = ? WHERE id = ?', next.hash, user.id);
  const member = get<{ workspace_id: string }>('SELECT workspace_id FROM members WHERE user_id = ? ORDER BY created_at LIMIT 1', user.id);
  if (!member) throw new PappusError('INVALID_RECOVERY_CODE', 'that recovery code is not valid', 401);
  // Recovery means a device may be lost: sign out every other session first.
  run('DELETE FROM sessions WHERE user_id = ?', user.id);
  return { ...sessionJson(startSession(ctx, user.id, member.workspace_id)), recoveryCode: next.code };
}

export function signout(_body: Record<string, unknown>, ctx: RequestContext) {
  if (ctx.session) run('DELETE FROM sessions WHERE hash = ?', ctx.session.hash);
  ctx.responseHeaders.push(['set-cookie', sessionCookie(ctx, '', 0)]);
  return { signedOut: true };
}

export function currentSession(ctx: RequestContext) {
  return sessionJson(requireSession(ctx));
}

export function addPasskeyOptions(_body: Record<string, unknown>, ctx: RequestContext) {
  const session = requireSession(ctx);
  const existing = all<{ id: string }>('SELECT id FROM passkeys WHERE user_id = ?', session.userId);
  if (existing.length >= MAX_PASSKEYS) throw new PappusError('TOO_MANY_PASSKEYS', `a developer can have at most ${MAX_PASSKEYS} passkeys`, 409);
  const workspace = get<{ name: string }>('SELECT name FROM workspaces WHERE id = ?', session.workspaceId);
  return {
    publicKey: {
      challenge: issueChallenge({ purpose: 'add-passkey', userId: session.userId }),
      rp: rpFor(ctx),
      user: { id: Buffer.from(session.userId).toString('base64url'), name: workspace?.name ?? 'Pappus', displayName: workspace?.name ?? 'Pappus' },
      pubKeyCredParams: PUB_KEY_PARAMS,
      excludeCredentials: existing.map((p) => ({ type: 'public-key', id: p.id })),
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
      attestation: 'none',
      timeout: CHALLENGE_MS,
    },
  };
}

export function addPasskeyVerify(body: Record<string, unknown>, ctx: RequestContext) {
  const session = requireSession(ctx);
  const credential = (body.credential ?? {}) as Record<string, unknown>;
  const response = (credential.response ?? {}) as Record<string, unknown>;
  const { take, found } = taker('add-passkey');
  const reg = verifyRegistration({ id: credential.id, ...response }, { takeChallenge: take, origins: allowedOrigins(ctx.origin) });
  if (found.challenge?.userId !== session.userId) throw new PappusError('CHALLENGE_EXPIRED', 'start adding the passkey again', 400);
  if (get('SELECT id FROM passkeys WHERE id = ?', reg.credentialId)) throw new PappusError('PASSKEY_EXISTS', 'this passkey is already registered', 409);
  run(
    'INSERT INTO passkeys (id, user_id, public_key, alg, sign_count, name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    reg.credentialId,
    session.userId,
    reg.publicKey,
    reg.alg,
    reg.signCount,
    passkeyName(ctx, body.name),
    Date.now(),
  );
  return sessionJson(session);
}

export function renamePasskey(body: Record<string, unknown>, params: Record<string, string>, ctx: RequestContext) {
  const session = requireSession(ctx);
  const result = run('UPDATE passkeys SET name = ? WHERE id = ? AND user_id = ?', cleanName(body.name, 'Passkey', 40), params.id, session.userId);
  if (Number(result.changes) === 0) throw new PappusError('NOT_FOUND', 'no such passkey', 404);
  return sessionJson(session);
}

export function deletePasskey(params: Record<string, string>, ctx: RequestContext) {
  const session = requireSession(ctx);
  const count = all('SELECT id FROM passkeys WHERE user_id = ?', session.userId).length;
  if (count <= 1) throw new PappusError('LAST_PASSKEY', 'add another passkey before removing this one, or you could not sign in', 409);
  const result = run('DELETE FROM passkeys WHERE id = ? AND user_id = ?', params.id, session.userId);
  if (Number(result.changes) === 0) throw new PappusError('NOT_FOUND', 'no such passkey', 404);
  // A passkey is removed when a device is lost or retired, so its sessions go too:
  // every session but this one is signed out.
  run('DELETE FROM sessions WHERE user_id = ? AND hash <> ?', session.userId, session.hash);
  return sessionJson(session);
}

export function newRecovery(_body: Record<string, unknown>, ctx: RequestContext) {
  const session = requireSession(ctx);
  const next = newRecoveryCode();
  run('UPDATE users SET recovery_hash = ? WHERE id = ?', next.hash, session.userId);
  return { recoveryCode: next.code };
}

export function renameWorkspace(body: Record<string, unknown>, ctx: RequestContext) {
  const session = requireSession(ctx);
  run('UPDATE workspaces SET name = ? WHERE id = ?', cleanName(body.name, 'My workspace'), session.workspaceId);
  return sessionJson(session);
}

/** Deletes the developer, their workspace and everything in it. Asks for the workspace name as confirmation. */
export function deleteAccount(body: Record<string, unknown>, ctx: RequestContext) {
  const session = requireSession(ctx);
  const workspace = get<{ name: string }>('SELECT name FROM workspaces WHERE id = ?', session.workspaceId);
  if (!workspace || body.confirm !== workspace.name) {
    throw new PappusError('CONFIRMATION_REQUIRED', 'type the workspace name exactly to delete it', 400);
  }
  transaction(() => {
    for (const table of ['request_log', 'usage_daily', 'events', 'payments', 'grant_watch']) {
      run(`DELETE FROM ${table} WHERE workspace_id = ?`, session.workspaceId);
    }
    run('DELETE FROM workspaces WHERE id = ?', session.workspaceId);
    run('DELETE FROM users WHERE id = ?', session.userId);
  });
  ctx.responseHeaders.push(['set-cookie', sessionCookie(ctx, '', 0)]);
  return { deleted: true };
}

/** Housekeeping: expired sessions. */
export function sweepSessions(now = Date.now()) {
  run('DELETE FROM sessions WHERE expires_at < ?', now);
}
