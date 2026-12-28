// Rate locks: the TypeScript mirror of the FX Hedge contract's pricing and settlement,
// checked against the contract's own test vectors (contracts/fx-hedge/src/test.rs), and
// the /v1/hedges routes through the real server with the chain stood in for.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Keypair, scValToNative, type xdr } from '@stellar/stellar-sdk';
import { fromStroops } from '../src/amount.ts';

process.env.PAPPUS_TESTNET_HEDGE = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

const { chain, forwardRate, lockedRate, parseCap, parseTenor, settlement, settleMatured, toRate, formatRate } = await import('../src/hedge.ts');
const { startServer } = await import('../src/server.ts');
const { openDatabase, useDatabase } = await import('../src/db.ts');

// Response shapes are checked field by field below.
type Loose = any;

const ONE = 10n ** 14n;
const USDC = 10_000_000n;
const DAYS_30 = 30 * 86_400;
const priceFor = (perUsd: bigint) => ONE / perUsd;

test('the mirror prices like the contract', () => {
  assert.equal(toRate(priceFor(1_600n)), 1_600n * ONE);
  const forward = forwardRate(1_600n * ONE, 3_000, DAYS_30);
  assert.equal(forward, 1_600n * ONE + (1_600n * ONE * 3_000n * BigInt(DAYS_30)) / (10_000n * 31_536_000n));
  assert.ok(forward > (1_639_452n * ONE) / 1_000n && forward < (1_639_453n * ONE) / 1_000n);
  assert.equal(lockedRate(forward, 'buy_usd', 50), forward + (forward * 50n) / 10_000n);
  assert.equal(lockedRate(forward, 'sell_usd', 50), forward - (forward * 50n) / 10_000n);
  assert.equal(forwardRate(ONE, -150, 365 * 86_400), ONE - (ONE * 150n) / 10_000n);
});

test('the mirror settles like the contract, rounding toward the pool and within the margin', () => {
  assert.equal(settlement('buy_usd', 1n, 4n, 3n, 100n), -1n);
  assert.equal(settlement('buy_usd', 1n, 2n, 3n, 100n), 0n);
  assert.equal(settlement('sell_usd', 10n, 4n, 2n, 3n), 3n);

  const rate = lockedRate(forwardRate(1_600n * ONE, 3_000, DAYS_30), 'buy_usd', 50);
  const fixing = toRate(priceFor(1_800n));
  const paid = settlement('buy_usd', 1_000n * USDC, rate, fixing, 200n * USDC);
  assert.equal(paid, (1_000n * USDC * (fixing - rate)) / fixing);
  assert.ok(paid > 84n * USDC && paid < 85n * USDC);
  assert.equal(settlement('buy_usd', 1_000n * USDC, rate, 3_200n * ONE, 200n * USDC), 200n * USDC);
  const owed = settlement('buy_usd', 1_000n * USDC, rate, toRate(priceFor(1_500n)), 200n * USDC);
  assert.ok(owed < -98n * USDC && owed > -99n * USDC);
});

test('tenors and caps are read strictly', () => {
  assert.equal(parseTenor('15m'), 900);
  assert.equal(parseTenor('12h'), 43_200);
  assert.equal(parseTenor('30d'), DAYS_30);
  for (const bad of ['5m', '91d', '1.5d', '30', 30, '', '30 d']) assert.throws(() => parseTenor(bad), { code: 'INVALID_TENOR' });
  assert.equal(parseCap(20), 2_000);
  assert.equal(parseCap('12.5'), 1_250);
  for (const bad of [4, '50.01', '1e1', -10, '', null]) assert.throws(() => parseCap(bad), { code: 'INVALID_CAP' });
  assert.equal(formatRate(1_600n * ONE), '1600');
  assert.equal(formatRate(ONE / 3n), '0.33333333333333');
});

// --- Routes -------------------------------------------------------------------------

const business = Keypair.random().publicKey();
const NOW = 1_800_000_000;
const spot = 1_600n * ONE;
const quoted = {
  spot,
  spot_at: BigInt(NOW - 60),
  forward: forwardRate(spot, 3_000, DAYS_30),
  rate: lockedRate(forwardRate(spot, 3_000, DAYS_30), 'buy_usd', 50),
  margin: 200n * USDC,
  maturity: BigInt(NOW + DAYS_30),
};
const raw = (over: Record<string, unknown> = {}) => ({
  id: 7n,
  owner: business,
  currency: 'ARS',
  side: ['BuyUsd'],
  notional: 1_000n * USDC,
  spot,
  rate: quoted.rate,
  margin: 200n * USDC,
  opened_at: BigInt(NOW - 600),
  maturity: BigInt(NOW + DAYS_30),
  status: ['Open'],
  fixing: 0n,
  payout: 0n,
  ...over,
});

let base = '';
let server: Server;
let balance = 500n * USDC;
let stored: Loose = raw();
let prepared: Array<{ source: string; method: string; args: unknown[] }> = [];
let prepareError: Error | null = null;
let held = 0n;
/** Hedges by id (index + 1), for the keeper. */
let book: Loose[] = [];

const post = async (path: string, body: unknown) => {
  const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Loose };
};
const get = async (path: string) => {
  const res = await fetch(base + path);
  return { status: res.status, body: (await res.json()) as Loose };
};
const terms = { network: 'testnet', currency: 'ars', side: 'buy_usd', amount: '1000', tenor: '30d', capPercent: 20 };

before(async () => {
  useDatabase(openDatabase(':memory:'));
  chain.now = () => NOW;
  chain.read = (async (_net: unknown, _contract: string, method: string, _args?: xdr.ScVal[]) => {
    switch (method) {
      case 'pool':
        return { free: 250n * USDC, reserved: 200n * USDC, collateral: 200n * USDC };
      case 'lastprice':
        return { price: priceFor(2_000n), timestamp: BigInt(NOW - 120) };
      case 'quote':
        return quoted;
      case 'balance':
        return balance;
      case 'hedge':
        return book.length ? (book[Number(_args?.[0] ? scValToNative(_args[0]) : 1) - 1] ?? null) : stored;
      case 'hedges_of':
        return [stored, raw({ id: 3n, status: ['Settled'], fixing: 1_800n * ONE, payout: 84n * USDC })];
      case 'market':
        return { carry_bps: 2_500, spread_bps: 40, min_notional: 10n * USDC, max_notional: 800n * USDC, active: true };
      case 'claimable':
        return held;
      case 'count':
        return BigInt(book.length);
      default:
        throw new Error(`unexpected read ${method}`);
    }
  }) as typeof chain.read;
  chain.prepare = (async (_net: unknown, source: string, _contract: string, method: string, args: xdr.ScVal[]) => {
    if (prepareError) throw prepareError;
    prepared.push({ source, method, args: args.map((a) => scValToNative(a)) });
    return { toXDR: () => 'AAAA-unsigned' };
  }) as unknown as typeof chain.prepare;
  server = await startServer(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => server.close());

beforeEach(() => {
  balance = 500n * USDC;
  stored = raw();
  prepared = [];
  prepareError = null;
  held = 0n;
  book = [];
});

test('markets list spot and forward rates for each currency, and the pool', async () => {
  const { status, body } = await get('/v1/hedges/markets?network=testnet');
  assert.equal(status, 200);
  assert.equal(body.pool.available, '250.0000000');
  assert.equal(body.limits.minTenor, '10m');
  const ars = body.markets.find((m: Loose) => m.currency === 'ARS');
  assert.equal(ars.spot, '2000');
  assert.equal(ars.forwards.length, 3);
  assert.equal(ars.forwards[1].forward, formatRate(forwardRate(2_000n * ONE, 2_500, DAYS_30))); // the contract's carry
  assert.ok(Number(ars.forwards[1].buyUsd) > Number(ars.forwards[1].sellUsd));
});

test('a quote comes from the contract, with what settles if the currency moves', async () => {
  const { status, body } = await post('/v1/hedges/quote', terms);
  assert.equal(status, 200);
  assert.equal(body.currency, 'ARS');
  assert.equal(body.rate, formatRate(quoted.rate));
  assert.equal(body.margin, '200.0000000');
  assert.equal(body.maturesAt, new Date((NOW + DAYS_30) * 1000).toISOString());
  const weaker = body.scenarios.find((s: Loose) => s.rateMove === '+10%');
  assert.equal(weaker.payout, '90.9090909', 'a weaker peso pays an importer: 1000 x 0.1 / 1.1');
  const stronger = body.scenarios.find((s: Loose) => s.rateMove === '-20%');
  assert.equal(stronger.payout, '-200.0000000', 'within the margin');
});

test('bad terms and mainnet are refused before the chain is asked', async () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ tenor: '5m' }, 'INVALID_TENOR'],
    [{ capPercent: 60 }, 'INVALID_CAP'],
    [{ currency: 'JPY' }, 'UNSUPPORTED_CURRENCY'],
    [{ side: 'long' }, 'INVALID_SIDE'],
    [{ amount: '5000' }, 'INVALID_AMOUNT'],
    [{ network: 'mainnet' }, 'TESTNET_ONLY'],
  ];
  for (const [change, code] of cases) {
    const { status, body } = await post('/v1/hedges/quote', { ...terms, ...change });
    assert.equal(body.error.code, code, JSON.stringify(change));
    assert.ok(status >= 400 && status < 500);
  }
});

test('opening builds the contract call with the slippage limit, for the business to sign', async () => {
  const { status, body } = await post('/v1/hedges', { ...terms, account: business, maxSlippagePercent: '1' });
  assert.equal(status, 200);
  assert.equal(body.xdr, 'AAAA-unsigned');
  const call = prepared[0];
  assert.equal(call.source, business);
  assert.equal(call.method, 'open');
  const [owner, currency, side, amount, tenor, cap, limit] = call.args as [string, string, string[], bigint, bigint, number, bigint];
  assert.equal(owner, business);
  assert.equal(currency, 'ARS');
  assert.deepEqual(side, ['BuyUsd']);
  assert.equal(amount, 1_000n * USDC);
  assert.equal(tenor, BigInt(DAYS_30));
  assert.equal(cap, 2_000);
  assert.equal(limit, quoted.rate + (quoted.rate * 100n) / 10_000n, 'an importer accepts a rate at most 1% higher');
  assert.equal(body.limit, formatRate(limit));
});

test('opening needs the margin in USDC, and maps contract refusals to API errors', async () => {
  balance = 199n * USDC;
  const poor = await post('/v1/hedges', { ...terms, account: business });
  assert.equal(poor.status, 422);
  assert.equal(poor.body.error.code, 'INSUFFICIENT_BALANCE');
  assert.equal(prepared.length, 0);

  balance = 500n * USDC;
  const { PappusError } = await import('../src/errors.ts');
  prepareError = new PappusError('SIMULATION_FAILED', 'open would fail: HostError: Error(Contract, #8)', 422);
  const moved = await post('/v1/hedges', { ...terms, account: business });
  assert.equal(moved.status, 409);
  assert.equal(moved.body.error.code, 'RATE_MOVED');
  prepareError = new PappusError('SIMULATION_FAILED', 'open would fail: HostError: Error(Contract, #9)', 422);
  assert.equal((await post('/v1/hedges', { ...terms, account: business })).body.error.code, 'POOL_EXHAUSTED');

  const bad = await post('/v1/hedges', { ...terms, account: 'GNOTANACCOUNT' });
  assert.equal(bad.body.error.code, 'INVALID_ACCOUNT');
});

test('an account lists its hedges with a mark at today\'s rate', async () => {
  const { status, body } = await get(`/v1/hedges?network=testnet&account=${business}`);
  assert.equal(status, 200);
  const [open, settled] = body.hedges;
  assert.equal(open.id, 'hg_7');
  assert.equal(open.status, 'open');
  assert.equal(open.mark.rate, '2000');
  assert.equal(open.mark.payout, fromStroops(settlement('buy_usd', 1_000n * USDC, quoted.rate, 2_000n * ONE, 200n * USDC)));
  assert.equal(settled.status, 'settled');
  assert.equal(settled.received, '284.0000000');
  assert.equal(settled.fixing, '1800');

  const one = await get('/v1/hedges/hg_7?network=testnet');
  assert.equal(one.body.id, 'hg_7');
  assert.equal(one.body.settleBy, new Date((NOW + DAYS_30 + 20 * 3600) * 1000).toISOString());
  assert.equal((await get('/v1/hedges/hg_x?network=testnet')).status, 404);
  stored = null;
  assert.equal((await get('/v1/hedges/hg_9?network=testnet')).body.error.code, 'HEDGE_NOT_FOUND');
});

test('settling waits for maturity, then builds the call for any account', async () => {
  const settler = Keypair.random().publicKey();
  const early = await post('/v1/hedges/hg_7/settle', { network: 'testnet', account: settler });
  assert.equal(early.status, 409);
  assert.equal(early.body.error.code, 'HEDGE_NOT_MATURED');

  stored = raw({ maturity: BigInt(NOW - 300) });
  const { status, body } = await post('/v1/hedges/hg_7/settle', { network: 'testnet', account: settler });
  assert.equal(status, 200);
  assert.equal(prepared[0].method, 'settle');
  assert.equal(prepared[0].source, settler);
  assert.deepEqual(prepared[0].args, [7n]);
  assert.equal(body.xdr, 'AAAA-unsigned');

  stored = raw({ status: ['Settled'] });
  assert.equal((await post('/v1/hedges/hg_7/settle', { network: 'testnet', account: settler })).body.error.code, 'HEDGE_CLOSED');
});

test('an AI assistant can price, build, list and settle rate locks through MCP', async () => {
  const { handleMcp, MODERN_VERSION } = await import('../src/mcp.ts');
  const call = async (name: string, args: Record<string, unknown>) => {
    const meta = {
      'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
      'io.modelcontextprotocol/clientInfo': { name: 'test', version: '0' },
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    const r = await handleMcp(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: meta } }), {
      'mcp-protocol-version': MODERN_VERSION,
      'mcp-method': 'tools/call',
      'mcp-name': name,
    });
    return (r.body as Loose).result;
  };
  stored = raw();
  prepared = [];

  const q = await call('quote_rate_lock', { currency: 'ARS', side: 'buy_usd', amount: '1000', tenor: '30d' });
  assert.notEqual(q.isError, true, q.content?.[0]?.text);
  assert.equal(q.structuredContent.margin, '200.0000000', 'capPercent defaults to 20');
  assert.match(q.content[0].text, /can lock [\d.]+ ARS per dollar/);
  assert.match(q.content[0].text, /Testnet only/);
  assert.match(q.content[0].text, /rate \+10%, it receives 90\.9090909 USDC; .*rate -20%, it pays 200 USDC/);

  const built = await call('build_rate_lock', { currency: 'ARS', side: 'buy_usd', amount: '1000', tenor: '30d', account: business });
  assert.equal(built.structuredContent.xdr, 'AAAA-unsigned');
  assert.match(built.structuredContent.sep7Uri, /^web\+stellar:tx\?/);
  assert.equal(prepared.at(-1)?.method, 'open');

  const list = await call('list_rate_locks', { account: business });
  assert.match(list.content[0].text, /hg_7: 1000 dollars to pay at/);
  assert.match(list.content[0].text, /hg_3: .*settled at 1800, received 284 USDC/);

  const early = await call('build_rate_lock_settlement', { id: 'hg_7', account: business });
  assert.equal(early.isError, true);
  assert.match(early.content[0].text, /HEDGE_NOT_MATURED/);
  stored = raw({ maturity: BigInt(NOW - 60) });
  const settle = await call('build_rate_lock_settlement', { id: 'hg_7', account: business });
  assert.equal(settle.structuredContent.id, 'hg_7');
  assert.equal(prepared.at(-1)?.method, 'settle');
  stored = raw();
});

test('markets show the terms the contract holds, not the deploy-time list', async () => {
  const { body } = await get('/v1/hedges/markets?network=testnet');
  const ars = body.markets.find((m: Loose) => m.currency === 'ARS');
  assert.equal(ars.carryPercent, '25');
  assert.equal(ars.spreadPercent, '0.4');
  assert.equal(ars.maxAmount, '800.0000000');
  assert.equal(ars.active, true);
});

test('what a settlement could not deliver is listed and can be claimed', async () => {
  const none = await post('/v1/hedges/claim', { network: 'testnet', account: business });
  assert.equal(none.body.error.code, 'NOTHING_TO_CLAIM');
  held = 284n * USDC;
  const list = await get(`/v1/hedges?network=testnet&account=${business}`);
  assert.equal(list.body.claimable, '284.0000000');
  const claim = await post('/v1/hedges/claim', { network: 'testnet', account: business });
  assert.equal(claim.status, 200, JSON.stringify(claim.body));
  assert.equal(claim.body.amount, '284.0000000');
  assert.deepEqual(prepared.at(-1), { source: business, method: 'claim', args: [business] });
});

test('the keeper settles every matured hedge with the operator key, and skips the rest', async () => {
  const submitted: string[] = [];
  const realSubmit = chain.submit;
  process.env.PAPPUS_RELAYER_SECRET ??= Keypair.random().secret();
  chain.submit = (async () => {
    submitted.push(String(prepared.at(-1)?.args[0]));
    return { hash: 'h', ledger: 1, returnValue: null };
  }) as typeof chain.submit;
  try {
    book = [
      raw({ id: 1n, status: ['Settled'] }),
      raw({ id: 2n, maturity: BigInt(NOW - 600) }),
      raw({ id: 3n, maturity: BigInt(NOW + 600) }),
      raw({ id: 4n, maturity: BigInt(NOW - 60) }),
    ];
    assert.deepEqual(await settleMatured(NOW), ['hg_2', 'hg_4']);
    assert.deepEqual(submitted, ['2', '4']);
    assert.ok(prepared.every((p) => p.method === 'settle'));

    // A settlement that fails on chain is retried later, not every minute.
    book = [...book, raw({ id: 5n, maturity: BigInt(NOW - 60) })];
    book[1] = raw({ id: 2n, status: ['Settled'] });
    book[3] = raw({ id: 4n, status: ['Settled'] });
    let attempts = 0;
    chain.submit = (async () => {
      attempts++;
      throw new Error('transaction failed');
    }) as typeof chain.submit;
    assert.deepEqual(await settleMatured(NOW), []);
    assert.deepEqual(await settleMatured(NOW + 60), []);
    assert.equal(attempts, 1);
    await settleMatured(NOW + 121);
    assert.equal(attempts, 2);
  } finally {
    chain.submit = realSubmit;
  }
});
