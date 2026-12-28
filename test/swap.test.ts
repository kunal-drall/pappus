// Swaps: the TypeScript mirror of the FX Pool contract's pricing and breakers, checked
// against the contract's own test vectors (contracts/fx-pool/src/test.rs), and the
// /v1/swaps routes through the real server with the chain stood in for.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Keypair, scValToNative, type xdr } from '@stellar/stellar-sdk';

const ONE = 10n ** 14n;
const UNIT = 10_000_000n;
const POOL = 'CBRD7235BBUCYNZIQQS6PJGETJPFQYLQLQWWYLX4D35BTZ3OGH57RAXQ';
const BRL_POOL = 'CCY2ENIV72K2RZJZGVQRKJ4BBTR7M35EQT3XU2L4FUCLFLCY5DFZ5CLP';
/** The test BRL's asset contract, as deployed on testnet. */
const BRL_TOKEN = 'CB6HSQRS3U3YHQX5FVOIC7E5MWY3HXTQG7BJ576QHVOZPCQJEQARM66Y';
const ROUTER = 'CB4OSEFTMQA2BWH5SV5APBBJWS6MRAJHTHRHYKBJ5EG5BFRHMJZYCUEJ';
process.env.PAPPUS_TESTNET_SWAP_POOLS = `ARS=${POOL},BRL=${BRL_POOL}`;
process.env.PAPPUS_TESTNET_SWAP_ROUTER = ROUTER;

const { chain, fill, isWeekend, poolStatus, rateOf, formatRate } = await import('../src/swap.ts');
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
    if (contract === ROUTER && method === 'quote') {
      const [poolIn, poolOut, amount] = args.map((a) => scValToNative(a)) as [string, string, bigint];
      const first = leg(poolIn, false, amount);
      const second = leg(poolOut, true, first.amount_out);
      return { first, second, amount_out: second.amount_out };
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
  chain.account = (async () => account) as typeof chain.account;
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
  assert.deepEqual(prepared.at(-1), { source: trader, contract: ROUTER, method: 'swap', args: [trader, BRL_POOL, POOL, 10n * UNIT, minOut] });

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
