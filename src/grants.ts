// Grant requests: an app asks the owner of a Pappus Account to give its agent
// key a spending allowance, without a database. The request is a signed token
// (tokens.ts) that the app shares as a link; the owner opens it on the
// approval page, may tighten the terms, and signs add_agent with the owner key
// in their own browser. Whether it was approved is read from the chain.
//
//   POST /v1/grants      { account, agentKey, limits, label, ... } -> { id, approveUrl, terms }
//   GET  /v1/grants/:id  -> { status: pending | approved | changed | revoked | expired, ... }

import { publicOrigin } from './context.ts';
import { StrKey } from '@stellar/stellar-sdk';
import { PappusError } from './errors.ts';
import { fromStroops } from './amount.ts';
import { readToken, signToken } from './tokens.ts';
import type { NetworkConfig } from './config.ts';
import {
  agentKeyBytes,
  agentState,
  parseAgentTerms,
  readAgentStatus,
  testnet,
  tokenContract,
  type AgentOnChain,
  type AgentState,
  type AgentTerms,
} from './account.ts';

/** How long the owner has to approve a request. */
export const GRANT_REQUEST_TTL_SEC = 24 * 60 * 60;
export const DEFAULT_GRANT_DAYS = 7;
const MAX_GRANT_DAYS = 365;
const MAX_LABEL = 40;
const MAX_RETURN_URL = 300;
// The approval page computes the expiry from the browser clock before the
// transaction lands, so the on-chain grant can run a little past start + days.
const EXPIRY_SLACK_SEC = 60 * 60;
// A grant that started before the request was made answers some earlier request.
const START_SLACK_SEC = 5 * 60;

export type GrantStatus = 'pending' | 'approved' | 'changed' | 'revoked' | 'expired';

interface GrantRequest {
  network: string;
  account: string;
  agent: Buffer;
  terms: AgentTerms;
  expiresInDays: number;
  label: string;
  returnUrl: string | null;
  /** Unix seconds. */
  createdAt: number;
  requestExpiresAt: number;
}

function requireLabel(value: unknown): string {
  const label = typeof value === 'string' ? value.trim() : '';
  if (!label || label.length > MAX_LABEL || /[\u0000-\u001f\u007f-\u009f]/.test(label)) {
    throw new PappusError('INVALID_LABEL', `label must name who is asking, 1 to ${MAX_LABEL} characters, e.g. "Acme shopping agent"`);
  }
  return label;
}

/** An https URL (http only for localhost) to send someone back to; null when absent. */
export function requireReturnUrl(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  const raw = typeof value === 'string' ? value.trim() : '';
  let url: URL | null = null;
  try {
    url = raw.length <= MAX_RETURN_URL ? new URL(raw) : null;
  } catch {
    url = null;
  }
  const local = url !== null && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!url || !(url.protocol === 'https:' || (url.protocol === 'http:' && local)) || url.username || url.password) {
    throw new PappusError('INVALID_RETURN_URL', `returnUrl must be an https:// URL of at most ${MAX_RETURN_URL} characters (http:// only for localhost)`);
  }
  return url.toString();
}

function requireDays(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_GRANT_DAYS;
  const days = Number(value);
  if (!Number.isFinite(days) || days <= 0 || days > MAX_GRANT_DAYS) {
    throw new PappusError('INVALID_AGENT', `expiresInDays must be more than 0 and at most ${MAX_GRANT_DAYS}`);
  }
  return days;
}

/** The requested terms as JSON: decimal strings, the way they were asked for. */
function termsJson(g: GrantRequest) {
  return {
    network: g.network,
    account: g.account,
    agent: g.agent.toString('hex'),
    agentAddress: StrKey.encodeEd25519PublicKey(g.agent),
    label: g.label,
    returnUrl: g.returnUrl,
    limits: Object.fromEntries(
      g.terms.limits.map((l) => [l.code, { perPeriod: fromStroops(l.perPeriod), perTx: l.perTx > 0n ? fromStroops(l.perTx) : null }]),
    ),
    periodHours: g.terms.periodSec / 3600,
    expiresInDays: g.expiresInDays,
    recipients: g.terms.recipients,
  };
}

const iso = (sec: number) => new Date(sec * 1000).toISOString();
const approveUrl = (id: string) => `${publicOrigin()}/approve?grant=${encodeURIComponent(id)}`;

/** POST /v1/grants: validate a request and sign it into a shareable id. */
export function createGrant(body: Record<string, unknown>, nowMs = Date.now()) {
  const net = testnet(body.network);
  const account = String(body.account ?? '').trim();
  if (!StrKey.isValidContract(account)) throw new PappusError('INVALID_ACCOUNT', 'account must be the C... address of a Pappus Account');
  const agent = agentKeyBytes(body.agentKey, 'agentKey');
  const label = requireLabel(body.label);
  const terms = parseAgentTerms(net, body);
  const expiresInDays = requireDays(body.expiresInDays);
  const returnUrl = requireReturnUrl(body.returnUrl);
  const createdAt = Math.floor(nowMs / 1000);
  const grant: GrantRequest = {
    network: net.name,
    account,
    agent,
    terms,
    expiresInDays,
    label,
    returnUrl,
    createdAt,
    requestExpiresAt: createdAt + GRANT_REQUEST_TTL_SEC,
  };
  const id = signToken('grant', 'g1', {
    v: 1,
    n: grant.network,
    a: account,
    k: agent.toString('hex'),
    l: terms.limits.map((l) => [l.code, l.perPeriod.toString(), l.perTx.toString()]),
    p: terms.periodSec,
    r: terms.recipients,
    d: expiresInDays,
    lb: label,
    u: returnUrl,
    c: createdAt,
    x: grant.requestExpiresAt,
  });
  return { id, approveUrl: approveUrl(id), terms: termsJson(grant), createdAt: iso(createdAt), requestExpiresAt: iso(grant.requestExpiresAt) };
}

/** Decode a grant id this server issued; the MAC makes its contents trustworthy. */
function readGrant(id: unknown): { grant: GrantRequest; net: NetworkConfig } {
  const p = readToken('grant', 'g1', id);
  if (!p || p.v !== 1) throw new PappusError('INVALID_GRANT', 'grant id was not issued by this server or has been altered');
  const net = testnet(p.n);
  const limits = (p.l as Array<[string, string, string]>).map(([code, perPeriod, perTx]) => ({
    code,
    contract: tokenContract(net, code),
    perPeriod: BigInt(perPeriod),
    perTx: BigInt(perTx),
  }));
  return {
    net,
    grant: {
      network: net.name,
      account: String(p.a),
      agent: Buffer.from(String(p.k), 'hex'),
      terms: { limits, periodSec: Number(p.p), recipients: (p.r as string[]) ?? [] },
      expiresInDays: Number(p.d),
      label: String(p.lb),
      returnUrl: typeof p.u === 'string' ? p.u : null,
      createdAt: Number(p.c),
      requestExpiresAt: Number(p.x),
    },
  };
}

/**
 * Whether an on-chain grant stays within what was asked: no token that wasn't
 * asked for, no higher limit or per-payment cap, no shorter period, no
 * recipient outside the list, and no longer life.
 */
export function withinRequest(onChain: AgentOnChain, asked: AgentTerms, expiresInDays: number): boolean {
  const byContract = new Map(asked.limits.map((l) => [l.contract, l]));
  const limitsOk = onChain.limits.every((l) => {
    const want = byContract.get(l.contract);
    if (!want || l.perPeriod > want.perPeriod) return false;
    return want.perTx === 0n || (l.perTx > 0n && l.perTx <= want.perTx);
  });
  const recipientsOk =
    asked.recipients.length === 0 || (onChain.recipients.length > 0 && onChain.recipients.every((r) => asked.recipients.includes(r)));
  const lifeOk = onChain.expiresAt - onChain.start <= Math.round(expiresInDays * 86_400) + EXPIRY_SLACK_SEC;
  return limitsOk && recipientsOk && onChain.periodSec >= asked.periodSec && lifeOk;
}

export type AgentReader = (net: NetworkConfig, account: string, key: Buffer) => Promise<AgentOnChain | null>;

async function readOrNull(net: NetworkConfig, account: string, key: Buffer): Promise<AgentOnChain | null> {
  try {
    return await readAgentStatus(net, account, key);
  } catch (error) {
    // An account that doesn't exist (yet) simply hasn't approved anything.
    if (error instanceof PappusError && error.code === 'NOT_FOUND') return null;
    throw error;
  }
}

function onChainJson(a: AgentOnChain, state: AgentState) {
  return {
    status: state,
    start: iso(a.start),
    expiresAt: iso(a.expiresAt),
    periodHours: a.periodSec / 3600,
    recipients: a.recipients,
    limits: Object.fromEntries(
      a.limits.map((l) => [l.code, { perPeriod: fromStroops(l.perPeriod), perTx: l.perTx > 0n ? fromStroops(l.perTx) : null, spent: fromStroops(l.spent) }]),
    ),
  };
}

/**
 * GET /v1/grants/:id: the request and where it stands on-chain.
 *   pending   not approved yet, and the link still works
 *   approved  the agent holds a grant made after the request, within its terms (the owner may have tightened them)
 *   changed   the agent holds a grant made after the request, but with terms the request didn't ask for
 *   revoked   the owner approved, then revoked all agents (or rotated the owner key)
 *   expired   the link ran out before approval, or the approved grant has run out
 */
export async function getGrant(id: unknown, options: { now?: number; read?: AgentReader } = {}) {
  const { grant, net } = readGrant(id);
  const nowSec = Math.floor((options.now ?? Date.now()) / 1000);
  const onChain = await (options.read ?? readOrNull)(net, grant.account, grant.agent);
  const answersThis = onChain !== null && onChain.start >= grant.createdAt - START_SLACK_SEC;
  let status: GrantStatus;
  let state: AgentState | null = null;
  if (onChain && answersThis) {
    state = agentState(onChain);
    status =
      state === 'revoked'
        ? 'revoked'
        : state === 'expired'
          ? 'expired'
          : withinRequest(onChain, grant.terms, grant.expiresInDays)
            ? 'approved'
            : 'changed';
  } else {
    status = nowSec >= grant.requestExpiresAt ? 'expired' : 'pending';
  }
  return {
    id: String(id).trim(),
    status,
    label: grant.label,
    terms: termsJson(grant),
    createdAt: iso(grant.createdAt),
    requestExpiresAt: iso(grant.requestExpiresAt),
    approveUrl: approveUrl(String(id).trim()),
    /** The agent's grant on-chain, if one was made for this request. */
    onChain: onChain && answersThis ? onChainJson(onChain, state ?? agentState(onChain)) : null,
  };
}
