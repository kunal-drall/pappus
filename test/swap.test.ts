// Swaps: the TypeScript mirror of the FX Pool contract's pricing and breakers, checked
// against the contract's own test vectors (contracts/fx-pool/src/test.rs), and the
// /v1/swaps routes through the real server with the chain stood in for.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Keypair, TransactionBuilder, scValToNative, type Operation, type xdr } from '@stellar/stellar-sdk';

const ONE = 10n ** 14n;
const UNIT = 10_000_000n;
const POOL = 'CBRD7235BBUCYNZIQQS6PJGETJPFQYLQLQWWYLX4D35BTZ3OGH57RAXQ';
const BRL_POOL = 'CCY2ENIV72K2RZJZGVQRKJ4BBTR7M35EQT3XU2L4FUCLFLCY5DFZ5CLP';
/** The test BRL's asset contract, as deployed on testnet. */
const BRL_TOKEN = 'CB6HSQRS3U3YHQX5FVOIC7E5MWY3HXTQG7BJ576QHVOZPCQJEQARM66Y';
const ROUTER = 'CBLFWJCSQT3EI7PGNKEMP7F4ISOSA6WJAO3EUEHMSCN3SPHSI5XNQ35N';
process.env.PAPPUS_TESTNET_SWAP_POOLS = `ARS=${POOL},BRL=${BRL_POOL}`;
process.env.PAPPUS_TESTNET_SWAP_ROUTER = ROUTER;

const { chain, fill, fillIn, isWeekend, poolStatus, rateOf, formatRate } = await import('../src/swap.ts');
const { network } = await import('../src/config.ts');
const { startServer } = await import('../src/server.ts');
const { SimulationError } = await import('../src/soroban.ts');
const { openDatabase, useDatabase } = await import('../src/db.ts');
const { tokenContract } = await import('../src/account.ts');

// Response shapes are checked field by field below.
type Loose = any;

const priceFor = (perUsd: bigint) => ONE / perUsd;
/** The oracle's BRL: 5.50 reais per dollar. */
const BRL_PRICE = (ONE * 100n) / 550n;
const BRL_RATE = (ONE * ONE) / BRL_PRICE;
/** Wednesday 2027-01-13 08:00 UTC, as in the contract's tests. */
const NOW = 1_799_827_200;

test('the mirror fills like the contract, rounding toward the pool', () => {
  // dollars_buy_pesos_at_the_oracle_rate_less_the_spread
  assert.deepEqual(fill(true, 100n * UNIT, 1_600n * ONE, 30), { out: 159_520n * UNIT, fee: 480n * UNIT });
  // pesos_buy_dollars_and_rounding_favours_the_pool
  assert.deepEqual(fill(false, 160_000n * UNIT, 1_600n * ONE, 30), { out: 99_7000000n, fee: 3000000n });
  const { out, fee } = fill(false, 1_234_567n, 1_600n * ONE, 30);
  assert.equal(out + fee, 1_234_567n / 1_600n);
  assert.ok(fee * 10_000n >= (out + fee) * 30n);
  // weekends_stay_open_at_a_wider_spread
  assert.equal(fill(true, 100n * UNIT, 1_600n * ONE, 100).out, 158_400n * UNIT);
});

test('weekends run from Friday 21:00 to Sunday 21:00 UTC', () => {
  assert.equal(isWeekend(NOW), false);
  const friday = NOW + 2 * 86_400 - 8 * 3600;
  assert.equal(isWeekend(friday + 20 * 3600 + 3540), false);
  assert.equal(isWeekend(friday + 21 * 3600), true);
  const sunday = friday + 2 * 86_400;
  assert.equal(isWeekend(sunday + 20 * 3600 + 3540), true);
  assert.equal(isWeekend(sunday + 21 * 3600), false);
});

test('the breakers decide as the contract does', () => {
  const config = { spread_bps: 30, weekend_spread_bps: 100, max_age: 600n, max_jump_bps: 300, limit_window: 50n * UNIT, limit_day: 250n * UNIT, active: true };
  const r = 1_600n * ONE;
  assert.equal(poolStatus(config, NOW, r, NOW - 600, r), 'open');
  assert.equal(poolStatus(config, NOW, r, NOW - 601, r), 'stale');
  assert.equal(poolStatus(config, NOW, r, NOW, null), 'breaker');
  assert.equal(poolStatus(config, NOW, 1_648n * ONE, NOW, r), 'open'); // exactly 3%
  assert.equal(poolStatus(config, NOW, 1_649n * ONE, NOW, r), 'breaker');
  assert.equal(poolStatus(config, NOW, null, null, null), 'no_price');
  assert.equal(poolStatus({ ...config, active: false }, NOW, r, NOW, r), 'paused');
  assert.equal(rateOf(priceFor(1_600n)), 1_600n * ONE);
  assert.equal(rateOf(0n), null);
  assert.equal(formatRate(1_600n * ONE + ONE / 4n), '1600.25');
});

test('buying exactly runs the fill backwards: the least amount that gives at least as much', () => {
  // The contract's own vector, backwards: 159,520 pesos cost exactly 100 dollars.
  assert.equal(fillIn(true, 159_520n * UNIT, 1_600n * ONE, 30), 100n * UNIT);
  const brl = (ONE * 550n) / 100n;
  for (const [usdIn, rate] of [[true, 1_600n * ONE], [false, 1_600n * ONE], [true, brl], [false, brl], [true, 1_629_927_700_018_494n * 10n ** 4n]] as const) {
    for (const spread of [0, 30, 100]) {
      for (const want of [1n, 7n, 1_234_567n, 15_952n * UNIT, 99_999_999_999n]) {
        const amountIn = fillIn(usdIn, want, rate, spread)!;
        assert.ok(fill(usdIn, amountIn, rate, spread).out >= want, `enough for ${want}`);
        assert.ok(amountIn === 1n || fill(usdIn, amountIn - 1n, rate, spread).out < want, `no less would do for ${want}`);
      }
    }
  }
  assert.equal(fillIn(true, 0n, 1_600n * ONE, 30), null);
  assert.equal(fillIn(true, UNIT, 1_600n * ONE, 10_000), null);
});

// --- Routes ---------------------------------------------------------------------------

const trader = Keypair.random().publicKey();
const net = network('testnet');
const ars = net.stablecoins.ARS;
let base = '';
let server: Server;
let flows = { window: { start: BigInt(NOW), net: 0n }, day: { start: BigInt(NOW - (NOW % 86_400)), net: 0n } };
let reserves = { usd: 60n * UNIT, local: 100_000n * UNIT };
let config: Loose;
let last: Loose;
let account: Loose;
let prepared: Array<{ source: string; contract: string; method: string; args: unknown[] }> = [];
let prepareFails: string | null = null;
/** Other accounts by id; anyone else is `account`. */
let accounts: Record<string, Loose> = {};
/** What the Stellar order book gives, by the amount sold; empty is no path. Horizon is down when it throws. */
let book: (from: string, to: string, amount: bigint) => Array<{ venue: string; amountOut: bigint; path: Array<{ code: string; issuer: string | null }> }> = () => [];
let bookAsked = 0;
/** What the order book charges, in the coin sold, for exactly an amount bought; empty is no path. */
let cost: (from: string, to: string, amountOut: bigint) => Array<{ amountIn: bigint; path: Array<{ code: string; issuer: string | null }> }> = () => [];

const post = async (path: string, body: unknown) => {
  const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Loose };
};
const get = async (path: string) => {
  const res = await fetch(base + path);
  return { status: res.status, body: (await res.json()) as Loose };
};

before(async () => {
  useDatabase(openDatabase(':memory:'));
  chain.now = () => NOW;
  /** Each pool's leg as the contract prices it: pesos at 1,600 and reais at 5.50 per dollar. */
  const leg = (pool: string, usdIn: boolean, amount: bigint) => {
    const rate = pool === BRL_POOL ? BRL_RATE : 1_600n * ONE;
    const r = fill(usdIn, amount, rate, 30);
    return { rate, rate_at: BigInt(NOW), spread_bps: 30, amount_out: r.out, fee: r.fee };
  };
  chain.read = (async (_net: unknown, contract: string, method: string, args: xdr.ScVal[] = []) => {
    if (contract === net.oracles.fx) {
      const brl = (scValToNative(args[0]) as string[])[1] === 'BRL';
      if (method === 'lastprice') return brl ? { ...last, price: BRL_PRICE } : last;
      if (method === 'price') return { price: brl ? BRL_PRICE : priceFor(1_600n), timestamp: BigInt(scValToNative(args[1])) };
    }
    // The contract's quote refuses a stale rate (FX Pool error 5).
    if (method === 'quote' && NOW - Number(last.timestamp) > 600) throw new SimulationError('HostError: Error(Contract, #5)');
    if (contract === ROUTER && method === 'quote') {
      const [sell, pools, amount] = args.map((a) => scValToNative(a)) as [string, string[], bigint];
      const legs = [];
      let usdIn = sell === tokenContract(net, 'USDC');
      let amt = amount;
      for (const pool of pools) {
        const q = leg(pool, usdIn, amt);
        legs.push(q);
        amt = q.amount_out;
        usdIn = !usdIn;
      }
      return { legs, amount_out: amt };
    }
    switch (method) {
      case 'config':
        return config;
      case 'reserves':
        return { ...reserves, ...flows };
      case 'quote':
        return leg(contract, scValToNative(args[0]) === tokenContract(net, 'USDC'), BigInt(scValToNative(args[1])));
      default:
        throw new Error(`unexpected read ${method}`);
    }
  }) as typeof chain.read;
  chain.account = (async (_net: unknown, id: string) => (id in accounts ? accounts[id] : account)) as typeof chain.account;
  chain.dex = (async (_net: unknown, from: { code: string }, to: { code: string }, amount: bigint) => {
    bookAsked++;
    return book(from.code, to.code, amount);
  }) as unknown as typeof chain.dex;
  chain.dexCost = (async (_net: unknown, from: { code: string }, to: { code: string }, amountOut: bigint) => cost(from.code, to.code, amountOut)) as unknown as typeof chain.dexCost;
  chain.prepare = (async (_net: unknown, source: string, contract: string, method: string, args: xdr.ScVal[]) => {
    if (prepareFails) throw new SimulationError(prepareFails);
    prepared.push({ source, contract, method, args: args.map((a) => scValToNative(a)) });
    return { toXDR: () => 'AAAA-unsigned' };
  }) as unknown as typeof chain.prepare;
  server = await startServer(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => server.close());

beforeEach(() => {
  config = { spread_bps: 30, weekend_spread_bps: 100, max_age: 600n, max_jump_bps: 300, limit_window: 50n * UNIT, limit_day: 250n * UNIT, active: true };
  last = { price: priceFor(1_600n), timestamp: BigInt(NOW - 120) };
  reserves = { usd: 60n * UNIT, local: 100_000n * UNIT };
  flows = { window: { start: BigInt(NOW), net: 0n }, day: { start: BigInt(NOW - (NOW % 86_400)), net: 0n } };
  account = {
    sequence: '100',
    balances: [
      { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: net.stablecoins.USDC.issuer, balance: '25.0000000' },
      { asset_type: 'credit_alphanum4', asset_code: 'ARS', asset_issuer: ars?.issuer, balance: '0.0000000' },
    ],
  };
  prepared = [];
  prepareFails = null;
  accounts = {};
  book = () => [];
  bookAsked = 0;
  cost = () => [];
});

test('markets show the rate, what a dollar buys and costs, reserves, limits and breakers', async () => {
  const { status, body } = await get('/v1/swaps/markets?network=testnet');
  assert.equal(status, 200, JSON.stringify(body));
  const pool = body.pools.find((p: Loose) => p.currency === 'ARS');
  assert.equal(pool.status, 'open');
  assert.equal(pool.rate, '1600');
  assert.equal(pool.dollarBuys, '1595.2');
  assert.ok(Number(pool.dollarCosts) > 1_604.8 && Number(pool.dollarCosts) < 1_604.9);
  assert.deepEqual(pool.reserves, { USDC: '60.0000000', ARS: '100000.0000000' });
  assert.equal(pool.limits.window.dollarsInLeft, '50.0000000');
  assert.equal(pool.breakers.maxJumpPercent, '3');
});

test('a dropped RPC read is tried again, so one hiccup neither fails the markets nor hides a rate', async () => {
  const real = chain.read;
  const dropped = new Set(['config', 'lastprice']);
  chain.read = (async (...args: Parameters<typeof chain.read>) => {
    const method = args[2];
    if (dropped.delete(method)) throw new Error('fetch failed');
    return real(...args);
  }) as typeof chain.read;
  try {
    const { status, body } = await get('/v1/swaps/markets?network=testnet');
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.pools.find((p: Loose) => p.currency === 'ARS').status, 'open');
    assert.equal(dropped.size, 0, 'both dropped reads were tried again');
  } finally {
    chain.read = real;
  }
});

test('a stale oracle shows as paused, and mainnet is refused', async () => {
  last = { price: priceFor(1_600n), timestamp: BigInt(NOW - 700) };
  const { body } = await get('/v1/swaps/markets?network=testnet');
  assert.equal(body.pools[0].status, 'stale');
  const main = await post('/v1/swaps/quote', { network: 'mainnet', sell: 'USDC', buy: 'ARS', amount: '10' });
  assert.equal(main.body.error.code, 'TESTNET_ONLY');
});

test('a quote comes from the contract, with the spread and the rate actually got', async () => {
  const { status, body } = await post('/v1/swaps/quote', { network: 'testnet', sell: 'usdc', buy: 'ars', amount: '10' });
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(body.sell, { asset: 'USDC', amount: '10.0000000' });
  assert.deepEqual(body.buy, { asset: 'ARS', amount: '15952.0000000' });
  assert.deepEqual(body.fee, { asset: 'ARS', amount: '48.0000000' });
  assert.equal(body.effectiveRate, '1595.2');
  assert.equal(body.spreadPercent, '0.3');
});

test('pairs, inventory and trading limits are checked before anything is signed', async () => {
  const pair = await post('/v1/swaps/quote', { network: 'testnet', sell: 'ARS', buy: 'EURC', amount: '10' });
  assert.equal(pair.body.error.code, 'UNSUPPORTED_PAIR');
  const same = await post('/v1/swaps/quote', { network: 'testnet', sell: 'USDC', buy: 'USDC', amount: '10' });
  assert.equal(same.body.error.code, 'SAME_ASSET');
  const deep = await post('/v1/swaps/quote', { network: 'testnet', sell: 'USDC', buy: 'ARS', amount: '70' });
  assert.equal(deep.body.error.code, 'INSUFFICIENT_LIQUIDITY');
  flows.window.net = 45n * UNIT;
  const limit = await post('/v1/swaps/quote', { network: 'testnet', sell: 'USDC', buy: 'ARS', amount: '6' });
  assert.equal(limit.status, 409);
  assert.equal(limit.body.error.code, 'TRADING_LIMIT');
  assert.ok(limit.body.error.details.resetsAt);
  // Selling pesos takes dollars out, which nets against what came in.
  const back = await post('/v1/swaps/quote', { network: 'testnet', sell: 'ARS', buy: 'USDC', amount: '16000' });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  config.active = false;
  const paused = await post('/v1/swaps/quote', { network: 'testnet', sell: 'USDC', buy: 'ARS', amount: '1' });
  assert.equal(paused.body.error.code, 'POOL_CLOSED');
});

test('building a swap checks the balance and trustline, then writes the minimum into the call', async () => {
  const terms = { network: 'testnet', sell: 'USDC', buy: 'ARS', amount: '10', account: trader };
  account.balances[0].balance = '9.9999999';
  const poor = await post('/v1/swaps', terms);
  assert.equal(poor.body.error.code, 'INSUFFICIENT_BALANCE');
  account.balances[0].balance = '25.0000000';
  account.balances.pop();
  const untrusted = await post('/v1/swaps', terms);
  assert.equal(untrusted.status, 409);
  assert.equal(untrusted.body.error.code, 'TRUSTLINE_REQUIRED');
  assert.equal(untrusted.body.error.details.asset, 'ARS');
  assert.match(untrusted.body.error.details.xdr, /^AAAA/);
  account.balances.push({ asset_type: 'credit_alphanum4', asset_code: 'ARS', asset_issuer: ars?.issuer, balance: '0' });

  const built = await post('/v1/swaps', { ...terms, maxSlippagePercent: '1' });
  assert.equal(built.status, 200, JSON.stringify(built.body));
  assert.equal(built.body.minReceived.amount, '15792.4800000');
  assert.equal(built.body.xdr, 'AAAA-unsigned');
  assert.deepEqual(prepared.at(-1), {
    source: trader,
    contract: POOL,
    method: 'swap',
    args: [trader, tokenContract(net, 'USDC'), 100_000_000n, 157_924_800_000n],
  });
  const tooLoose = await post('/v1/swaps', { ...terms, maxSlippagePercent: '5' });
  assert.equal(tooLoose.body.error.code, 'TOLERANCE_TOO_HIGH');
});

test('a pool-only coin swaps like the others, but quotes and the relayer leave it out', async () => {
  const brl = net.swapCoins.BRL;
  assert.ok(brl, 'BRL is a pool-only test coin');
  assert.equal(net.stablecoins.BRL, undefined);
  // The relayer's allowlist and payment links know coins by tokenContract, which doesn't know BRL.
  assert.throws(() => tokenContract(net, 'BRL'), /token must be XLM or one of/);
  const quote = await post('/v1/quotes', { network: 'testnet', from: 'USDC', to: 'BRL', amount: '10' });
  assert.equal(quote.body.error.code, 'UNSUPPORTED_ASSET');

  const markets = await get('/v1/swaps/markets?network=testnet');
  const pool = markets.body.pools.find((p: Loose) => p.currency === 'BRL');
  assert.equal(pool.name, 'Brazilian real');
  assert.deepEqual(pool.asset, { code: 'BRL', issuer: brl.issuer, contract: BRL_TOKEN, simulated: true });

  const buying = { network: 'testnet', sell: 'USDC', buy: 'BRL', amount: '10', account: trader };
  const untrusted = await post('/v1/swaps', buying);
  assert.equal(untrusted.body.error.code, 'TRUSTLINE_REQUIRED');
  assert.equal(untrusted.body.error.details.issuer, brl.issuer);
  account.balances.push({ asset_type: 'credit_alphanum4', asset_code: 'BRL', asset_issuer: brl.issuer, balance: '20.0000000' });
  const built = await post('/v1/swaps', buying);
  assert.equal(built.status, 200, JSON.stringify(built.body));
  assert.equal(prepared.at(-1)?.contract, BRL_POOL);

  const selling = await post('/v1/swaps', { ...buying, sell: 'BRL', buy: 'USDC', amount: '20' });
  assert.equal(selling.status, 200, JSON.stringify(selling.body));
  assert.deepEqual(prepared.at(-1)?.args.slice(0, 2), [trader, BRL_TOKEN]);
});

test('two currencies swap through the router in one transaction, each pool pricing its own leg', async () => {
  const markets = await get('/v1/swaps/markets?network=testnet');
  assert.deepEqual(markets.body.router, { contract: ROUTER, name: 'FX Router' });

  // 10 reais: 1.81 dollars at 5.50 less 0.3%, then 1,600 pesos each less 0.3%.
  const dollars = fill(false, 10n * UNIT, BRL_RATE, 30).out;
  const pesos = fill(true, dollars, 1_600n * ONE, 30).out;
  const { status, body } = await post('/v1/swaps/quote', { network: 'testnet', sell: 'brl', buy: 'ars', amount: '10' });
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.contract, ROUTER);
  assert.equal(body.via.asset, 'USDC');
  assert.equal(body.via.amount, `${dollars / UNIT}.${String(dollars % UNIT).padStart(7, '0')}`);
  assert.equal(body.buy.amount, `${pesos / UNIT}.${String(pesos % UNIT).padStart(7, '0')}`);
  assert.deepEqual(
    body.route.map((l: Loose) => [l.pool, l.sell.asset, l.buy.asset]),
    [
      [BRL_POOL, 'BRL', 'USDC'],
      [POOL, 'USDC', 'ARS'],
    ],
  );
  assert.equal(body.rateUnit, 'ARS per BRL');
  assert.equal(body.rate, formatRate((1_600n * ONE * ONE) / BRL_RATE));
  assert.equal(body.spreadPercent, '0.6');
  assert.ok(Number(body.effectiveRate) < Number(body.rate) * 0.995 && Number(body.effectiveRate) > Number(body.rate) * 0.993);

  // The account holds reais and can hold pesos; it needs no USDC for the dollars in the middle.
  account.balances = [
    { asset_type: 'credit_alphanum4', asset_code: 'BRL', asset_issuer: net.swapCoins.BRL.issuer, balance: '20.0000000' },
    { asset_type: 'credit_alphanum4', asset_code: 'ARS', asset_issuer: ars?.issuer, balance: '0' },
  ];
  const built = await post('/v1/swaps', { network: 'testnet', sell: 'BRL', buy: 'ARS', amount: '10', account: trader, maxSlippagePercent: '1' });
  assert.equal(built.status, 200, JSON.stringify(built.body));
  const minOut = (pesos * 9_900n) / 10_000n;
  assert.deepEqual(prepared.at(-1), { source: trader, contract: ROUTER, method: 'swap', args: [trader, BRL_TOKEN, [BRL_POOL, POOL], 10n * UNIT, minOut, trader] });

  // The other way round, the pools swap places.
  const back = await post('/v1/swaps/quote', { network: 'testnet', sell: 'ARS', buy: 'BRL', amount: '1600' });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.deepEqual(back.body.route.map((l: Loose) => l.pool), [POOL, BRL_POOL]);
  assert.equal(back.body.rateUnit, 'BRL per ARS');
});

test('a route is held to both pools\' limits, and the router\'s refusals read plainly', async () => {
  // Selling reais takes dollars out of the real pool, which has 49 of its 50 left to go out.
  flows.window.net = -49n * UNIT;
  const limited = await post('/v1/swaps/quote', { network: 'testnet', sell: 'BRL', buy: 'ARS', amount: '10' });
  assert.equal(limited.status, 409);
  assert.equal(limited.body.error.code, 'TRADING_LIMIT');
  assert.equal(limited.body.error.details.pool, 'BRL');
  assert.match(limited.body.error.message, /the BRL pool/);
  flows.window.net = 0n;
  config.active = false;
  const paused = await post('/v1/swaps/quote', { network: 'testnet', sell: 'BRL', buy: 'ARS', amount: '10' });
  assert.equal(paused.body.error.code, 'POOL_CLOSED');
  config.active = true;

  account.balances.push({ asset_type: 'credit_alphanum4', asset_code: 'BRL', asset_issuer: net.swapCoins.BRL.issuer, balance: '20.0000000' });
  prepareFails = 'HostError: Error(Contract, #104)';
  const moved = await post('/v1/swaps', { network: 'testnet', sell: 'BRL', buy: 'ARS', amount: '10', account: trader });
  assert.equal(moved.status, 409);
  assert.equal(moved.body.error.code, 'RATE_MOVED');
  const unknown = await post('/v1/swaps/quote', { network: 'testnet', sell: 'BRL', buy: 'EURC', amount: '10' });
  assert.equal(unknown.body.error.code, 'UNSUPPORTED_PAIR');
  assert.match(unknown.body.error.message, /any two of USDC, ARS, BRL/);
});

// --- Best execution and paying others ---------------------------------------------------

/** The first operation of an unsigned transaction. */
const firstOp = (x: string) => TransactionBuilder.fromXDR(x, net.passphrase).operations[0] as Operation.PathPaymentStrictSend;
const stroops = (n: bigint) => `${n / UNIT}.${String(n % UNIT).padStart(7, '0')}`;

test('the order book fills when it beats the pool, and never for less than the pool gives', async () => {
  // 10 dollars buy 15,952 pesos from the pool; the book gives 15,990 straight, or 15,900.
  let out = 15_990n * UNIT;
  book = (from, to) => (from === 'USDC' && to === 'ARS' ? [{ venue: 'stellar-dex (direct)', amountOut: out, path: [] }] : []);
  const better = await post('/v1/swaps/quote', { network: 'testnet', sell: 'USDC', buy: 'ARS', amount: '10' });
  assert.equal(better.status, 200, JSON.stringify(better.body));
  assert.equal(better.body.venue, 'stellar_dex');
  assert.equal(better.body.contract, null);
  assert.equal(better.body.buy.amount, '15990.0000000');
  assert.deepEqual(better.body.route, []);
  assert.deepEqual(better.body.path, []);
  assert.equal(better.body.spreadPercent, null);
  // The oracle's 16,000 less the 15,990 the book gives.
  assert.deepEqual(better.body.fee, { asset: 'ARS', amount: '10.0000000' });
  assert.deepEqual(better.body.compared, {
    fxPool: { asset: 'ARS', amount: '15952.0000000', available: true },
    stellarDex: { asset: 'ARS', amount: '15990.0000000', available: true },
  });

  // The path payment's floor is the pool's price, even inside the slippage allowed.
  const built = await post('/v1/swaps', { network: 'testnet', sell: 'USDC', buy: 'ARS', amount: '10', account: trader, maxSlippagePercent: '1' });
  assert.equal(built.status, 200, JSON.stringify(built.body));
  assert.equal(built.body.minReceived.amount, '15952.0000000');
  const op = firstOp(built.body.xdr);
  assert.equal(op.type, 'pathPaymentStrictSend');
  assert.equal(op.destination, trader);
  assert.equal(op.sendAmount, '10.0000000');
  assert.equal(op.destMin, '15952.0000000');
  assert.equal(prepared.length, 0, 'nothing runs through the pool');
  // A loose allowance on a wide lead keeps the allowance.
  out = 16_500n * UNIT;
  const wide = await post('/v1/swaps', { network: 'testnet', sell: 'USDC', buy: 'ARS', amount: '10', account: trader, maxSlippagePercent: '0.5' });
  assert.equal(firstOp(wide.body.xdr).destMin, stroops((16_500n * UNIT * 9_950n) / 10_000n));

  // A worse book leaves the swap with the pool, and says so.
  out = 15_900n * UNIT;
  const worse = await post('/v1/swaps/quote', { network: 'testnet', sell: 'USDC', buy: 'ARS', amount: '10' });
  assert.equal(worse.body.venue, 'fx_pool');
  assert.equal(worse.body.contract, POOL);
  assert.deepEqual(worse.body.compared.stellarDex, { asset: 'ARS', amount: '15900.0000000', available: false, reason: 'below the pools’ price at the oracle’s rate' });
  const forced = await post('/v1/swaps/quote', { network: 'testnet', sell: 'USDC', buy: 'ARS', amount: '10', venue: 'stellar_dex' });
  assert.equal(forced.status, 422);
  assert.equal(forced.body.error.code, 'NO_SAFE_ROUTE');
  assert.equal(forced.body.error.details.floor, '15952.0000000');

  // Asked for the pool alone, the book isn't consulted.
  const asked = bookAsked;
  const pool = await post('/v1/swaps/quote', { network: 'testnet', sell: 'USDC', buy: 'ARS', amount: '10', venue: 'fx_pool' });
  assert.equal(pool.body.venue, 'fx_pool');
  assert.equal(pool.body.compared.stellarDex, null);
  assert.equal(bookAsked, asked);
  const bad = await post('/v1/swaps/quote', { network: 'testnet', sell: 'USDC', buy: 'ARS', amount: '10', venue: 'cex' });
  assert.equal(bad.body.error.code, 'INVALID_VENUE');
});

test('when the pool can\'t fill, the book still can above the pool\'s price; with no oracle rate nothing fills', async () => {
  flows.window.net = 45n * UNIT;
  let out = 9_580n * UNIT;
  book = () => [{ venue: 'stellar-dex (1 hop)', amountOut: out, path: [{ code: 'XLM', issuer: null }] }];
  // 6 dollars would pass the pool's 5-minute limit; the book gives more than the pool's 9,571.20.
  const around = await post('/v1/swaps/quote', { network: 'testnet', sell: 'USDC', buy: 'ARS', amount: '6' });
  assert.equal(around.status, 200, JSON.stringify(around.body));
  assert.equal(around.body.venue, 'stellar_dex');
  assert.deepEqual(around.body.path, ['XLM']);
  assert.equal(around.body.compared.fxPool.available, false);
  assert.match(around.body.compared.fxPool.reason, /5-minute limit/);
  const built = await post('/v1/swaps', { network: 'testnet', sell: 'USDC', buy: 'ARS', amount: '6', account: trader });
  assert.equal(firstOp(built.body.xdr).path[0].isNative(), true);

  // Below the pool's price the limit stands, and the error says what the book offered.
  out = 9_000n * UNIT;
  const held = await post('/v1/swaps/quote', { network: 'testnet', sell: 'USDC', buy: 'ARS', amount: '6' });
  assert.equal(held.body.error.code, 'TRADING_LIMIT');
  assert.equal(held.body.error.details.orderBook, '9000.0000000');
  assert.ok(held.body.error.details.resetsAt);

  // Horizon down: the pool alone decides.
  flows.window.net = 0n;
  book = () => {
    throw new Error('fetch failed');
  };
  const down = await post('/v1/swaps/quote', { network: 'testnet', sell: 'USDC', buy: 'ARS', amount: '6' });
  assert.equal(down.body.venue, 'fx_pool');
  assert.deepEqual(down.body.compared.stellarDex, { asset: 'ARS', amount: null, available: false, reason: 'no order book path for this amount' });
  const none = await post('/v1/swaps/quote', { network: 'testnet', sell: 'USDC', buy: 'ARS', amount: '6', venue: 'stellar_dex' });
  assert.equal(none.body.error.code, 'NO_ROUTE');

  // A stale oracle stops both venues, however good the book looks.
  book = () => [{ venue: 'stellar-dex (direct)', amountOut: 99_999n * UNIT, path: [] }];
  last = { price: priceFor(1_600n), timestamp: BigInt(NOW - 700) };
  const stale = await post('/v1/swaps/quote', { network: 'testnet', sell: 'USDC', buy: 'ARS', amount: '6' });
  assert.equal(stale.status, 503);
  assert.equal(stale.body.error.code, 'PRICE_STALE');
});

test('a swap can pay someone else in their currency, through the router', async () => {
  const supplier = Keypair.random().publicKey();
  // The payer holds dollars and can't hold pesos; the supplier can.
  account.balances.pop();
  accounts[supplier] = { sequence: '7', balances: [{ asset_type: 'credit_alphanum4', asset_code: 'ARS', asset_issuer: ars?.issuer, balance: '0' }] };
  const terms = { network: 'testnet', sell: 'USDC', buy: 'ARS', amount: '10', account: trader, to: supplier, maxSlippagePercent: '1' };
  const built = await post('/v1/swaps', terms);
  assert.equal(built.status, 200, JSON.stringify(built.body));
  assert.equal(built.body.to, supplier);
  assert.equal(built.body.contract, ROUTER);
  // One pool through the router, which delivers to the supplier.
  assert.deepEqual(prepared.at(-1), {
    source: trader,
    contract: ROUTER,
    method: 'swap',
    args: [trader, tokenContract(net, 'USDC'), [POOL], 10n * UNIT, 157_924_800_000n, supplier],
  });

  // Reais in, pesos to the supplier, in one transaction.
  account.balances.push({ asset_type: 'credit_alphanum4', asset_code: 'BRL', asset_issuer: net.swapCoins.BRL.issuer, balance: '20.0000000' });
  const cross = await post('/v1/swaps', { ...terms, sell: 'BRL' });
  assert.equal(cross.status, 200, JSON.stringify(cross.body));
  assert.deepEqual(prepared.at(-1)?.args.slice(1, 3), [BRL_TOKEN, [BRL_POOL, POOL]]);
  assert.equal(prepared.at(-1)?.args[5], supplier);

  // On the order book the supplier is the path payment's destination.
  book = () => [{ venue: 'stellar-dex (direct)', amountOut: 15_990n * UNIT, path: [] }];
  const onBook = await post('/v1/swaps', terms);
  assert.equal(onBook.body.venue, 'stellar_dex');
  assert.equal(firstOp(onBook.body.xdr).destination, supplier);

  // The supplier must exist and hold a trustline; only it can add one.
  accounts[supplier] = { sequence: '7', balances: [] };
  const untrusted = await post('/v1/swaps', terms);
  assert.equal(untrusted.status, 422);
  assert.equal(untrusted.body.error.code, 'DESTINATION_NO_TRUSTLINE');
  assert.equal(untrusted.body.error.details.asset, 'ARS');
  accounts[supplier] = null;
  const missing = await post('/v1/swaps', terms);
  assert.equal(missing.body.error.code, 'DESTINATION_NOT_FOUND');
  const invalid = await post('/v1/swaps', { ...terms, to: 'GABC' });
  assert.equal(invalid.body.error.code, 'INVALID_ACCOUNT');
  assert.match(invalid.body.error.message, /^to must be/);
});

test('buying an exact amount: the pools sell for what it costs, and the order book may not charge more', async () => {
  // 15,952 pesos cost exactly 10 dollars at the pool.
  const exact = { network: 'testnet', sell: 'USDC', buy: 'ARS', buyAmount: '15952' };
  const quoted = await post('/v1/swaps/quote', exact);
  assert.equal(quoted.status, 200, JSON.stringify(quoted.body));
  assert.equal(quoted.body.exact, 'buy');
  assert.equal(quoted.body.venue, 'fx_pool');
  assert.deepEqual(quoted.body.sell, { asset: 'USDC', amount: '10.0000000' });
  assert.deepEqual(quoted.body.buy, { asset: 'ARS', amount: '15952.0000000' });
  assert.deepEqual(quoted.body.compared.fxPool, { asset: 'USDC', amount: '10.0000000', available: true });

  // The pool sells the quoted amount and must deliver all of it: no slippage below an invoice.
  const built = await post('/v1/swaps', { ...exact, account: trader, maxSlippagePercent: '1' });
  assert.equal(built.status, 200, JSON.stringify(built.body));
  assert.deepEqual(prepared.at(-1)?.args, [trader, tokenContract(net, 'USDC'), 10n * UNIT, 15_952n * UNIT]);
  assert.equal(built.body.minReceived.amount, '15952.0000000');
  assert.deepEqual(built.body.maxSent, { asset: 'USDC', amount: '10.0000000' });

  // Cheaper on the book: an exact strict-receive payment, capped at the pools' cost.
  cost = (from, to, amountOut) => (from === 'USDC' && to === 'ARS' && amountOut === 15_952n * UNIT ? [{ amountIn: 99_800_000n, path: [] }] : []);
  const cheaper = await post('/v1/swaps/quote', exact);
  assert.equal(cheaper.body.venue, 'stellar_dex');
  assert.equal(cheaper.body.sell.amount, '9.9800000');
  assert.equal(cheaper.body.buy.amount, '15952.0000000');
  assert.deepEqual(cheaper.body.compared.stellarDex, { asset: 'USDC', amount: '9.9800000', available: true });
  const strict = (x: string) => TransactionBuilder.fromXDR(x, net.passphrase).operations[0] as Operation.PathPaymentStrictReceive;
  const loose = await post('/v1/swaps', { ...exact, account: trader, maxSlippagePercent: '1' });
  assert.equal(strict(loose.body.xdr).type, 'pathPaymentStrictReceive');
  assert.equal(strict(loose.body.xdr).destAmount, '15952.0000000');
  assert.equal(strict(loose.body.xdr).sendMax, '10.0000000', 'never more than the pools charge');
  const tight = await post('/v1/swaps', { ...exact, account: trader, maxSlippagePercent: '0.1' });
  assert.equal(strict(tight.body.xdr).sendMax, '9.9899800');
  assert.deepEqual(tight.body.maxSent, { asset: 'USDC', amount: '9.9899800' });

  // Dearer on the book: the pools fill, and forcing the book is refused against their cost.
  cost = () => [{ amountIn: 101_000_000n, path: [] }];
  const dearer = await post('/v1/swaps/quote', exact);
  assert.equal(dearer.body.venue, 'fx_pool');
  assert.equal(dearer.body.compared.stellarDex.reason, 'costs more than the pools at the oracle’s rate');
  const forced = await post('/v1/swaps/quote', { ...exact, venue: 'stellar_dex' });
  assert.equal(forced.body.error.code, 'NO_SAFE_ROUTE');
  assert.equal(forced.body.error.details.ceiling, '10.0000000');

  const both = await post('/v1/swaps/quote', { ...exact, amount: '10' });
  assert.equal(both.body.error.code, 'INVALID_AMOUNT');
});

test('an exact invoice in another currency, paid through both pools to the supplier', async () => {
  const supplier = Keypair.random().publicKey();
  accounts[supplier] = { sequence: '7', balances: [{ asset_type: 'credit_alphanum4', asset_code: 'ARS', asset_issuer: ars?.issuer, balance: '0' }] };
  account.balances.push({ asset_type: 'credit_alphanum4', asset_code: 'BRL', asset_issuer: net.swapCoins.BRL.issuer, balance: '100.0000000' });
  const built = await post('/v1/swaps', { network: 'testnet', sell: 'BRL', buy: 'ARS', buyAmount: '5000', account: trader, to: supplier });
  assert.equal(built.status, 200, JSON.stringify(built.body));
  // The dollars the peso pool needs, then the reais the real pool needs for them.
  const dollars = fillIn(true, 5_000n * UNIT, 1_600n * ONE, 30)!;
  const reais = fillIn(false, dollars, BRL_RATE, 30)!;
  assert.equal(built.body.sell.amount, stroops(reais));
  assert.ok(BigInt(built.body.buy.amount.replace('.', '')) >= 5_000n * UNIT);
  assert.deepEqual(prepared.at(-1)?.args, [trader, BRL_TOKEN, [BRL_POOL, POOL], reais, 5_000n * UNIT, supplier]);
  assert.equal(built.body.minReceived.amount, '5000.0000000');
});
