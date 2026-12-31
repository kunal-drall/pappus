// The Treasury coin's price: the keeper that copies RedStone's mainnet USDY record into the
// testnet FX Feed (src/feed.ts), and the /v1/treasury view, with the chain stood in for.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, scValToNative, type xdr } from '@stellar/stellar-sdk';

process.env.PAPPUS_RELAYER_SECRET ??= Keypair.random().secret();

const { chain, formatPrice, getTreasury, mirrorTreasuryPrice, redstoneUsdy, resetMirror, scale, REDSTONE_USDY } = await import('../src/feed.ts');
const { network, treasuryCoin } = await import('../src/config.ts');

const net = network('testnet');
const coin = treasuryCoin(net);
const NOW = 1_798_717_800;
/** RedStone's record: $1.15864728 at 8 decimals, published 11 hours earlier. */
const REDSTONE = { price: 115_864_728n, timestamp: BigInt(NOW - 11 * 3600) };
const IN_FEED = 115_864_728_000_000n;

type Call = { contract: string; method: string; args: xdr.ScVal[] };

/** Stands in for both networks: RedStone on mainnet, the feed on testnet. */
function stub(feedHolds: { price: bigint; timestamp: bigint } | null, opts: { submit?: () => Promise<{ hash: string }> } = {}) {
  const reads: Call[] = [];
  const prepared: Call[] = [];
  chain.now = () => NOW;
  chain.read = (async (n: { name: string }, contract: string, method: string, args: xdr.ScVal[] = []) => {
    reads.push({ contract, method, args });
    if (n.name === 'mainnet') {
      assert.equal(contract, REDSTONE_USDY.contract);
      if (method === 'decimals') return 8;
      if (method === 'lastprice') return REDSTONE;
    } else {
      if (method === 'source_price') return feedHolds;
      if (method === 'lastprice') return feedHolds && { price: feedHolds.price, timestamp: BigInt(NOW - (NOW % 300)) };
      if (method === 'config') return { max_age: 46_800n, max_step_bps: 200 };
    }
    throw new Error(`unexpected read ${method}`);
  }) as typeof chain.read;
  chain.prepare = (async (_n: unknown, _source: string, contract: string, method: string, args: xdr.ScVal[]) => {
    prepared.push({ contract, method, args });
    return {} as never;
  }) as typeof chain.prepare;
  chain.submit = (opts.submit ?? (async () => ({ hash: 'ab'.repeat(32), ledger: 1, returnValue: null }))) as unknown as typeof chain.submit;
  return { reads, prepared };
}

beforeEach(() => resetMirror());

test('prices move between decimals as the contract moves them', () => {
  assert.equal(scale(115_864_728n, 8, 14), IN_FEED);
  assert.equal(scale(IN_FEED, 14, 8), 115_864_728n);
  assert.equal(scale(19n, 1, 0), 1n);
  assert.equal(formatPrice(IN_FEED), '1.15864728');
  assert.equal(formatPrice(2n * 10n ** 14n), '2');
});

test('RedStone’s record is read from mainnet in the feed’s decimals', async () => {
  stub(null);
  const r = await redstoneUsdy();
  assert.deepEqual(r, { price: IN_FEED, timestamp: Number(REDSTONE.timestamp), sourceDecimals: 8 });
});

test('the keeper copies a newer record with RedStone’s own timestamp', { skip: !coin && 'no Treasury coin deployed' }, async () => {
  const { prepared } = stub({ price: IN_FEED - 2_000_000n, timestamp: REDSTONE.timestamp - 43_200n });
  const hash = await mirrorTreasuryPrice(NOW);
  assert.equal(hash, 'ab'.repeat(32));
  assert.equal(prepared.length, 1);
  assert.equal(prepared[0].contract, coin!.oracle);
  assert.equal(prepared[0].method, 'push');
  assert.equal(scValToNative(prepared[0].args[0]), IN_FEED);
  assert.equal(scValToNative(prepared[0].args[1]), REDSTONE.timestamp);
});

test('the keeper leaves the feed alone when it already holds that record', { skip: !coin && 'no Treasury coin deployed' }, async () => {
  const { prepared } = stub({ price: IN_FEED, timestamp: REDSTONE.timestamp });
  assert.equal(await mirrorTreasuryPrice(NOW), null);
  assert.equal(prepared.length, 0);
});

test('after a failure the keeper waits before trying again', { skip: !coin && 'no Treasury coin deployed' }, async () => {
  let sent = 0;
  const { prepared } = stub(null, {
    submit: async () => {
      sent++;
      throw new Error('tx_bad_seq');
    },
  });
  const quiet = console.error;
  console.error = () => {};
  try {
    assert.equal(await mirrorTreasuryPrice(NOW), null);
    assert.equal(await mirrorTreasuryPrice(NOW + 30), null);
    assert.equal(sent, 1);
    assert.equal(prepared.length, 1);
    // Two minutes on, it tries again.
    assert.equal(await mirrorTreasuryPrice(NOW + 121), null);
    assert.equal(sent, 2);
  } finally {
    console.error = quiet;
  }
});

test('the treasury view says where the price comes from and when it stops', { skip: !coin && 'no Treasury coin deployed' }, async () => {
  stub({ price: IN_FEED, timestamp: REDSTONE.timestamp });
  const t = await getTreasury({ network: 'testnet' });
  assert.equal(t.coin.code, coin!.code);
  assert.deepEqual(t.coin.standsInFor, { code: 'USDY', issuer: REDSTONE_USDY.issuer, network: 'mainnet' });
  assert.equal(t.source?.price, '1.15864728');
  assert.equal(t.source?.ageSec, 11 * 3600);
  assert.equal(t.feed.status, 'live');
  assert.equal(t.feed.copiedLatest, true);
  assert.equal(t.feed.price, '1.15864728');
  assert.equal(t.feed.stopsAt, new Date((Number(REDSTONE.timestamp) + 46_800) * 1000).toISOString());
  assert.equal(t.feed.maxStepPercent, '2');
});

test('a feed whose record is too old says so', { skip: !coin && 'no Treasury coin deployed' }, async () => {
  stub({ price: IN_FEED, timestamp: REDSTONE.timestamp });
  const read = chain.read;
  chain.read = (async (n: { name: string }, contract: string, method: string, args: xdr.ScVal[] = []) =>
    n.name === 'testnet' && method === 'lastprice' ? null : read(n as never, contract, method, args)) as typeof chain.read;
  const t = await getTreasury({ network: 'testnet' });
  assert.equal(t.feed.status, 'stale');
});

test('mainnet has no Treasury route', async () => {
  await assert.rejects(getTreasury({ network: 'mainnet' }), { code: 'TESTNET_ONLY' });
});
