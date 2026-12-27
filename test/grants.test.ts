// Grant requests without the network: validation, tamper-evidence, expiry, and
// how an on-chain grant (read through a stub) maps to a status.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { network } from '../src/config.ts';
import { PappusError } from '../src/errors.ts';
import { tokenContract, type AgentOnChain } from '../src/account.ts';
import { createGrant, getGrant, type AgentReader } from '../src/grants.ts';

const net = network('testnet');
const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 1));
const AGENT = Buffer.alloc(32, 7);
const USDC = tokenContract(net, 'USDC');
const EURC = tokenContract(net, 'EURC');
const SHOP = Keypair.random().publicKey();
const CAFE = Keypair.random().publicKey();
const NOW = Date.UTC(2027, 0, 1, 12);
const NOW_SEC = NOW / 1000;
const HOUR = 3600;

const code = (expected: string) => (e: unknown) => e instanceof PappusError && e.code === expected;

const request = (over: Record<string, unknown> = {}) => ({
  account: ACCOUNT,
  agentKey: AGENT.toString('hex'),
  label: 'Acme shopping agent',
  limits: { USDC: { perPeriod: '50', perTx: '10' } },
  recipients: [SHOP, CAFE],
  expiresInDays: 7,
  returnUrl: 'https://acme.example/connected',
  ...over,
});

/** An on-chain grant that matches the request exactly, made a minute after it. */
function granted(over: Partial<AgentOnChain> = {}): AgentOnChain {
  const start = NOW_SEC + 60;
  return {
    limits: [{ code: 'USDC', contract: USDC, perPeriod: 500_000_000n, perTx: 100_000_000n, spent: 0n }],
    periodSec: 24 * HOUR,
    recipients: [SHOP, CAFE],
    expiresAt: start + 7 * 86_400 - 30,
    start,
    grantEpoch: 0,
    epoch: 0,
    now: start + HOUR,
    windowStart: start,
    windowEnd: start + 86_400,
    ...over,
  };
}

const reader = (value: AgentOnChain | null): AgentReader => async () => value;
const statusOf = async (id: string, onChain: AgentOnChain | null, now = NOW + HOUR * 1000) =>
  (await getGrant(id, { now, read: reader(onChain) })).status;

// --- creating ---------------------------------------------------------------------

test('a grant request returns a signed id, an approval link and the terms as decimal strings', () => {
  const g = createGrant(request(), NOW);
  assert.match(g.id, /^g1\.[\w-]+\.[\w-]+$/);
  assert.equal(g.approveUrl, `https://pappus.dev/approve?grant=${g.id}`);
  assert.equal(g.requestExpiresAt, new Date(NOW + 24 * HOUR * 1000).toISOString());
  assert.deepEqual(g.terms, {
    network: 'testnet',
    account: ACCOUNT,
    agent: AGENT.toString('hex'),
    agentAddress: StrKey.encodeEd25519PublicKey(AGENT),
    label: 'Acme shopping agent',
    returnUrl: 'https://acme.example/connected',
    limits: { USDC: { perPeriod: '50.0000000', perTx: '10.0000000' } },
    periodHours: 24,
    expiresInDays: 7,
    recipients: [SHOP, CAFE],
  });
});

test('defaults: daily period, 7 days, anyone, no cap; a G... agent key is accepted', () => {
  const g = createGrant(
    { account: ACCOUNT, agentKey: StrKey.encodeEd25519PublicKey(AGENT), label: 'Bot', limits: { USDC: '5' } },
    NOW,
  );
  assert.equal(g.terms.agent, AGENT.toString('hex'));
  assert.equal(g.terms.periodHours, 24);
  assert.equal(g.terms.expiresInDays, 7);
  assert.deepEqual(g.terms.recipients, []);
  assert.deepEqual(g.terms.limits, { USDC: { perPeriod: '5.0000000', perTx: null } });
  assert.equal(g.terms.returnUrl, null);
});

test('the approval link follows PAPPUS_PUBLIC_URL', () => {
  const before = process.env.PAPPUS_PUBLIC_URL;
  process.env.PAPPUS_PUBLIC_URL = 'http://localhost:8787/';
  try {
    const g = createGrant(request(), NOW);
    assert.equal(g.approveUrl, `http://localhost:8787/approve?grant=${g.id}`);
  } finally {
    if (before === undefined) delete process.env.PAPPUS_PUBLIC_URL;
    else process.env.PAPPUS_PUBLIC_URL = before;
  }
});

test('grant requests are validated', () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ network: 'mainnet' }, 'TESTNET_ONLY'],
    [{ network: 'devnet' }, 'INVALID_NETWORK'],
    [{ account: 'GABC' }, 'INVALID_ACCOUNT'],
    [{ account: SHOP }, 'INVALID_ACCOUNT'],
    [{ agentKey: 'xyz' }, 'INVALID_KEY'],
    [{ agentKey: ACCOUNT }, 'INVALID_KEY'],
    [{ label: '' }, 'INVALID_LABEL'],
    [{ label: '   ' }, 'INVALID_LABEL'],
    [{ label: 'x'.repeat(41) }, 'INVALID_LABEL'],
    [{ label: 'line\nbreak' }, 'INVALID_LABEL'],
    [{ label: 42 }, 'INVALID_LABEL'],
    [{ limits: {} }, 'INVALID_AGENT'],
    [{ limits: { USDC: { perPeriod: '5', perTx: '6' } } }, 'INVALID_AGENT'],
    [{ limits: { USDC: 'lots' } }, 'INVALID_AMOUNT'],
    [{ limits: { BTC: '1' } }, 'UNSUPPORTED_ASSET'],
    [{ periodHours: 0 }, 'INVALID_AGENT'],
    [{ recipients: ['GNOPE'] }, 'INVALID_ACCOUNT'],
    [{ recipients: Array.from({ length: 9 }, () => Keypair.random().publicKey()) }, 'INVALID_AGENT'],
    [{ expiresInDays: 0 }, 'INVALID_AGENT'],
    [{ expiresInDays: 366 }, 'INVALID_AGENT'],
    [{ returnUrl: 'javascript:alert(1)' }, 'INVALID_RETURN_URL'],
    [{ returnUrl: 'http://acme.example/' }, 'INVALID_RETURN_URL'],
    [{ returnUrl: 'https://user:pass@acme.example/' }, 'INVALID_RETURN_URL'],
    [{ returnUrl: `https://acme.example/${'a'.repeat(300)}` }, 'INVALID_RETURN_URL'],
    [{ returnUrl: 'not a url' }, 'INVALID_RETURN_URL'],
  ];
  for (const [over, expected] of cases) {
    assert.throws(() => createGrant(request(over), NOW), code(expected), JSON.stringify(over).slice(0, 80));
  }
  assert.doesNotThrow(() => createGrant(request({ returnUrl: 'http://localhost:3000/done' }), NOW));
});

// --- reading back -------------------------------------------------------------------

test('an altered, foreign or malformed grant id is refused', async () => {
  const { id } = createGrant(request(), NOW);
  const [prefix, body, mac] = id.split('.');
  const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
  const richer = Buffer.from(JSON.stringify({ ...payload, l: [['USDC', '50000000000', '0']] })).toString('base64url');
  const bad = [`${prefix}.${richer}.${mac}`, `${prefix}.${body}.${mac.slice(0, -2)}AA`, `q1.${body}.${mac}`, 'g1..', 'nonsense', 42, null];
  for (const value of bad) {
    await assert.rejects(getGrant(value, { now: NOW, read: reader(null) }), code('INVALID_GRANT'), String(value).slice(0, 40));
  }
});

test('a grant reads back with its terms', async () => {
  const created = createGrant(request(), NOW);
  const g = await getGrant(created.id, { now: NOW, read: reader(null) });
  assert.equal(g.status, 'pending');
  assert.equal(g.label, 'Acme shopping agent');
  assert.deepEqual(g.terms, created.terms);
  assert.equal(g.requestExpiresAt, created.requestExpiresAt);
  assert.equal(g.approveUrl, created.approveUrl);
  assert.equal(g.onChain, null);
});

test('an unapproved request expires after 24 hours', async () => {
  const { id } = createGrant(request(), NOW);
  assert.equal(await statusOf(id, null, NOW + 23 * HOUR * 1000), 'pending');
  assert.equal(await statusOf(id, null, NOW + 24 * HOUR * 1000), 'expired');
});

test('an on-chain grant within the request is approved, even after the request window', async () => {
  const { id } = createGrant(request(), NOW);
  assert.equal(await statusOf(id, granted()), 'approved');
  const g = await getGrant(id, { now: NOW + 48 * HOUR * 1000, read: reader(granted()) });
  assert.equal(g.status, 'approved');
  assert.deepEqual(g.onChain?.limits, { USDC: { perPeriod: '50.0000000', perTx: '10.0000000', spent: '0.0000000' } });
  assert.equal(g.onChain?.status, 'active');
});

test('the owner may tighten: lower limits, a lower cap, fewer recipients, a longer period, a shorter life', async () => {
  const { id } = createGrant(request(), NOW);
  const tighter = granted({
    limits: [{ code: 'USDC', contract: USDC, perPeriod: 200_000_000n, perTx: 50_000_000n, spent: 0n }],
    recipients: [SHOP],
    periodSec: 7 * 86_400,
    expiresAt: NOW_SEC + 60 + 86_400,
  });
  assert.equal(await statusOf(id, tighter), 'approved');
});

test('terms the request did not ask for read as changed', async () => {
  const { id } = createGrant(request(), NOW);
  const looser: Array<[string, Partial<AgentOnChain>]> = [
    ['a higher limit', { limits: [{ code: 'USDC', contract: USDC, perPeriod: 600_000_000n, perTx: 100_000_000n, spent: 0n }] }],
    ['no per-payment cap', { limits: [{ code: 'USDC', contract: USDC, perPeriod: 500_000_000n, perTx: 0n, spent: 0n }] }],
    ['another token', { limits: [{ code: 'EURC', contract: EURC, perPeriod: 1n, perTx: 1n, spent: 0n }] }],
    ['anyone as recipient', { recipients: [] }],
    ['a recipient not asked for', { recipients: [SHOP, Keypair.random().publicKey()] }],
    ['a shorter period', { periodSec: HOUR }],
    ['a longer life', { expiresAt: NOW_SEC + 60 + 30 * 86_400 }],
  ];
  for (const [label, over] of looser) {
    assert.equal(await statusOf(id, granted(over)), 'changed', label);
  }
  // A request for anyone accepts any recipient list.
  const open = createGrant(request({ recipients: [] }), NOW);
  assert.equal(await statusOf(open.id, granted({ recipients: [SHOP] })), 'approved');
});

test('revoke_all and expiry of the approved grant show through', async () => {
  const { id } = createGrant(request(), NOW);
  assert.equal(await statusOf(id, granted({ epoch: 1 })), 'revoked');
  const g = granted();
  assert.equal(await statusOf(id, { ...g, now: g.expiresAt }), 'expired');
});

test('a grant older than the request answers an earlier request, not this one', async () => {
  const { id } = createGrant(request(), NOW);
  const old = granted({ start: NOW_SEC - 2 * 86_400, expiresAt: NOW_SEC + 86_400 });
  const g = await getGrant(id, { now: NOW + HOUR * 1000, read: reader(old) });
  assert.equal(g.status, 'pending');
  assert.equal(g.onChain, null);
});
