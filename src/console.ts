// The console's own API, under /console/api. It is authenticated by the session
// cookie a passkey sign-in sets, and only our own pages may call it. It is not
// part of the public API: integrations use API keys on /v1.

import type { RequestContext } from './context.ts';
import { isMode, type Mode } from './context.ts';
import { PappusError } from './errors.ts';
import {
  addPasskeyOptions,
  addPasskeyVerify,
  currentSession,
  deleteAccount,
  deletePasskey,
  newRecovery,
  recover,
  renamePasskey,
  renameWorkspace,
  requireSession,
  signinOptions,
  signinVerify,
  signout,
  signupOptions,
  signupVerify,
} from './identity.ts';
import { createKey, listKeys, revokeKey, rollKey, updateKey } from './apikeys.ts';
import {
  EVENT_TYPES,
  createEndpoint,
  deleteEndpoint,
  getEvent,
  listDeliveries,
  listEndpoints,
  listEvents,
  retryDelivery,
  revealSecret,
  rotateSecret,
  sendTest,
  updateEndpoint,
} from './webhooks.ts';
import { createLink, listLinks, updateLink } from './links.ts';
import { createCashout, listCashouts } from './cashout.ts';
import { getLog, getPayment, listLogs, listPayments, overview, usage } from './ledger.ts';

export type ConsoleHandler = (body: Record<string, unknown>, params: Record<string, string>, query: URLSearchParams, ctx: RequestContext) => unknown;

export interface ConsoleRoute {
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  handler: ConsoleHandler;
  /** Sign-in routes run without a session. */
  open?: boolean;
  perHour?: number;
}

const mode = (query: URLSearchParams | Record<string, unknown>, field = 'mode'): Mode => {
  const value = query instanceof URLSearchParams ? query.get(field) : query[field];
  if (value === null || value === undefined || value === '') return 'test';
  if (!isMode(value)) throw new PappusError('INVALID_MODE', 'mode must be "test" or "live"');
  return value;
};

const ws = (ctx: RequestContext) => requireSession(ctx).workspaceId;
const num = (q: URLSearchParams, k: string) => (q.get(k) === null ? undefined : Number(q.get(k)));
const str = (q: URLSearchParams, k: string) => q.get(k) ?? undefined;

export const consoleRoutes: ConsoleRoute[] = [
  // Sign-up, sign-in and recovery
  { method: 'POST', path: '/console/api/auth/signup/options', open: true, perHour: 30, handler: (b, _p, _q, ctx) => signupOptions(b, ctx) },
  { method: 'POST', path: '/console/api/auth/signup/verify', open: true, perHour: 30, handler: (b, _p, _q, ctx) => signupVerify(b, ctx) },
  { method: 'POST', path: '/console/api/auth/signin/options', open: true, perHour: 120, handler: (b, _p, _q, ctx) => signinOptions(b, ctx) },
  { method: 'POST', path: '/console/api/auth/signin/verify', open: true, perHour: 120, handler: (b, _p, _q, ctx) => signinVerify(b, ctx) },
  { method: 'POST', path: '/console/api/auth/recover', open: true, perHour: 10, handler: (b, _p, _q, ctx) => recover(b, ctx) },
  { method: 'POST', path: '/console/api/auth/signout', open: true, handler: (b, _p, _q, ctx) => signout(b, ctx) },
  // Open, so a signed-out page load is a plain answer rather than a 401 in the browser console.
  { method: 'GET', path: '/console/api/session', open: true, handler: (_b, _p, _q, ctx) => (ctx.session ? { signedIn: true, ...currentSession(ctx) } : { signedIn: false }) },

  // The developer's own settings
  { method: 'POST', path: '/console/api/passkeys/options', perHour: 30, handler: (b, _p, _q, ctx) => addPasskeyOptions(b, ctx) },
  { method: 'POST', path: '/console/api/passkeys/verify', handler: (b, _p, _q, ctx) => addPasskeyVerify(b, ctx) },
  { method: 'POST', path: '/console/api/passkeys/:id', handler: (b, p, _q, ctx) => renamePasskey(b, p, ctx) },
  { method: 'DELETE', path: '/console/api/passkeys/:id', handler: (_b, p, _q, ctx) => deletePasskey(p, ctx) },
  { method: 'POST', path: '/console/api/recovery-code', handler: (b, _p, _q, ctx) => newRecovery(b, ctx) },
  { method: 'POST', path: '/console/api/workspace', handler: (b, _p, _q, ctx) => renameWorkspace(b, ctx) },
  { method: 'POST', path: '/console/api/account/delete', handler: (b, _p, _q, ctx) => deleteAccount(b, ctx) },

  // Overview, logs, usage, payments and events
  { method: 'GET', path: '/console/api/overview', handler: (_b, _p, q, ctx) => overview(ws(ctx), mode(q)) },
  { method: 'GET', path: '/console/api/usage', handler: (_b, _p, q, ctx) => usage(ws(ctx), mode(q), num(q, 'days') ?? 30) },
  {
    method: 'GET',
    path: '/console/api/logs',
    handler: (_b, _p, q, ctx) => listLogs(ws(ctx), mode(q), { status: str(q, 'status'), before: str(q, 'before'), limit: num(q, 'limit'), keyId: str(q, 'keyId'), q: str(q, 'q') }),
  },
  { method: 'GET', path: '/console/api/logs/:id', handler: (_b, p, _q, ctx) => getLog(ws(ctx), p.id) },
  {
    method: 'GET',
    path: '/console/api/payments',
    handler: (_b, _p, q, ctx) => listPayments(ws(ctx), mode(q), { status: str(q, 'status'), before: str(q, 'before'), limit: num(q, 'limit') }),
  },
  { method: 'GET', path: '/console/api/payments/:id', handler: (_b, p, _q, ctx) => getPayment(ws(ctx), p.id) },
  {
    method: 'GET',
    path: '/console/api/events',
    handler: (_b, _p, q, ctx) => listEvents(ws(ctx), mode(q), { type: str(q, 'type'), before: str(q, 'before'), limit: num(q, 'limit') }),
  },
  {
    method: 'GET',
    path: '/console/api/events/:id',
    handler: (_b, p, _q, ctx) => ({ event: getEvent(ws(ctx), p.id), deliveries: listDeliveries(ws(ctx), { eventId: p.id }) }),
  },
  { method: 'GET', path: '/console/api/event-types', handler: () => ({ data: Object.entries(EVENT_TYPES).map(([type, description]) => ({ type, description })) }) },

  // API keys
  { method: 'GET', path: '/console/api/keys', handler: (_b, _p, q, ctx) => ({ data: listKeys(ws(ctx), q.get('mode') ? mode(q) : undefined) }) },
  { method: 'POST', path: '/console/api/keys', perHour: 60, handler: (b, _p, _q, ctx) => createKey(ws(ctx), b, requireSession(ctx).userId) },
  { method: 'POST', path: '/console/api/keys/:id', handler: (b, p, _q, ctx) => updateKey(ws(ctx), p.id, b) },
  { method: 'POST', path: '/console/api/keys/:id/roll', perHour: 60, handler: (_b, p, _q, ctx) => rollKey(ws(ctx), p.id, requireSession(ctx).userId) },
  { method: 'POST', path: '/console/api/keys/:id/revoke', handler: (_b, p, _q, ctx) => revokeKey(ws(ctx), p.id) },

  // Payment links
  { method: 'GET', path: '/console/api/links', handler: (_b, _p, q, ctx) => listLinks({ workspaceId: ws(ctx), mode: mode(q) }, { before: str(q, 'before'), limit: num(q, 'limit') }) },
  { method: 'POST', path: '/console/api/links', perHour: 120, handler: (b, _p, _q, ctx) => createLink({ workspaceId: ws(ctx), mode: mode(b) }, { ...b, network: undefined }) },
  { method: 'POST', path: '/console/api/links/:id', handler: (b, p, _q, ctx) => updateLink({ workspaceId: ws(ctx), mode: mode(b) }, p.id, b) },

  // Cash-outs started from the console belong to the workspace, so they show here and send its webhooks.
  { method: 'GET', path: '/console/api/cashouts', handler: (_b, _p, q, ctx) => listCashouts(ws(ctx), mode(q), { before: str(q, 'before'), limit: num(q, 'limit') }) },
  {
    method: 'POST',
    path: '/console/api/cashouts',
    perHour: 60,
    handler: (b, _p, _q, ctx) => createCashout(b, { workspaceId: ws(ctx), mode: b.network === 'mainnet' ? 'live' : 'test' }),
  },

  // Webhooks
  { method: 'GET', path: '/console/api/webhooks', handler: (_b, _p, q, ctx) => ({ data: listEndpoints(ws(ctx), q.get('mode') ? mode(q) : undefined) }) },
  { method: 'POST', path: '/console/api/webhooks', perHour: 60, handler: (b, _p, _q, ctx) => createEndpoint(ws(ctx), b) },
  { method: 'POST', path: '/console/api/webhooks/:id', handler: (b, p, _q, ctx) => updateEndpoint(ws(ctx), p.id, b) },
  { method: 'DELETE', path: '/console/api/webhooks/:id', handler: (_b, p, _q, ctx) => deleteEndpoint(ws(ctx), p.id) },
  { method: 'GET', path: '/console/api/webhooks/:id/secret', handler: (_b, p, _q, ctx) => revealSecret(ws(ctx), p.id) },
  { method: 'POST', path: '/console/api/webhooks/:id/secret', handler: (_b, p, _q, ctx) => rotateSecret(ws(ctx), p.id) },
  { method: 'POST', path: '/console/api/webhooks/:id/test', perHour: 120, handler: (_b, p, _q, ctx) => sendTest(ws(ctx), p.id) },
  {
    method: 'GET',
    path: '/console/api/webhooks/:id/deliveries',
    handler: (_b, p, q, ctx) => ({ data: listDeliveries(ws(ctx), { endpointId: p.id, limit: num(q, 'limit') }) }),
  },
  { method: 'POST', path: '/console/api/deliveries/:id/retry', handler: (_b, p, _q, ctx) => retryDelivery(ws(ctx), p.id) },
];
