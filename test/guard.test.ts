// The off-chain guard must give exactly the answers the contract gives.
// Values here are the ones in contracts/fx-guard/src/test.rs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_POLICY } from '../src/config.ts';
import {
  GuardError,
  RATE_SCALE,
  checkTolerance,
  computeReference,
  deviationBps,
  formatRate,
  minOut,
  rateFromPrices,
  type FeedReading,
} from '../src/guard.ts';

const NOW = 1_800_000_000;
const ONE = 10n ** 14n;
const EUR_USD = 107_000_000_000_000n; // 1.07
const EURC_USD = 107_200_000_000_000n; // 1.072
const FX_RATE = 93_457_943_925_233n;
const MARKET_RATE = 93_283_582_089_552n;
const MEDIAN = (FX_RATE + MARKET_RATE) / 2n;

const feed = (
  name: string,
  rate: bigint | null,
  timestamp: number | null = NOW - 60,
  kind: FeedReading['kind'] = name === 'fiat' ? 'official' : 'market',
  spot?: bigint,
): FeedReading => ({ name, kind, oracle: 'C...', from: null, to: null, rate, timestamp, ...(spot === undefined ? {} : { spot }) });

const fx = () => feed('fiat', rateFromPrices(ONE, EUR_USD));
const market = () => feed('market', rateFromPrices(ONE, EURC_USD));
const marketAt = (name: string, price: bigint) => feed(name, rateFromPrices(ONE, price));

test('rates match the contract', () => {
  assert.equal(rateFromPrices(ONE, EUR_USD), FX_RATE);
  assert.equal(rateFromPrices(ONE, EURC_USD), MARKET_RATE);
  assert.equal(rateFromPrices(EUR_USD, ONE), EUR_USD); // reverse pair: 1.07 USDC per EURC
});

test('the reference is the market rate, checked against the official rate', () => {
  const r = computeReference([fx(), market()], DEFAULT_POLICY, NOW);
  assert.equal(r.rate, MARKET_RATE);
  assert.equal(r.marketRate, MARKET_RATE);
  assert.equal(r.officialRate, FX_RATE);
  assert.equal(r.basisBps, -18);
  assert.equal(r.feedsUsed, 2);
  assert.equal(r.spreadBps, 0);
  assert.equal(r.jumpBps, null);
  assert.equal(r.oldestTimestamp, NOW - 60);
});

test('with only official feeds the reference is their median', () => {
  const r = computeReference([fx(), feed('fiat2', MARKET_RATE, NOW - 60, 'official')], DEFAULT_POLICY, NOW);
  assert.equal(r.rate, MEDIAN);
  assert.equal(r.spreadBps, 18);
  assert.equal(r.marketRate, null);
  assert.equal(r.basisBps, null);
});

test('stale feed is ignored', () => {
  const r = computeReference([fx(), feed('fiat2', MARKET_RATE, NOW - 10_000, 'official')], { ...DEFAULT_POLICY, minFeeds: 1 }, NOW);
  assert.equal(r.feedsUsed, 1);
  assert.equal(r.rate, FX_RATE);
});

test('a stale official feed does not drop the basis bound', () => {
  const depegged = [marketAt('market', 120_000_000_000_000n), marketAt('dex', 120_000_000_000_000n)];
  assert.throws(
    () => computeReference([fx(), ...depegged], DEFAULT_POLICY, NOW),
    (e: unknown) => e instanceof GuardError && e.code === 'BASIS_TOO_WIDE',
  );
  // Two market feeds still meet minFeeds, but the pair has an official feed and none is fresh.
  assert.throws(
    () => computeReference([feed('fiat', FX_RATE, NOW - 10_000), ...depegged], DEFAULT_POLICY, NOW),
    (e: unknown) => e instanceof GuardError && e.code === 'NOT_ENOUGH_FRESH_FEEDS',
  );
});

test('stale market feeds do not fall back to the official rate', () => {
  const officials = [fx(), feed('fiat2', FX_RATE, NOW - 60, 'official')];
  assert.equal(computeReference([...officials, market()], DEFAULT_POLICY, NOW).rate, MARKET_RATE);
  assert.throws(
    () => computeReference([...officials, feed('market', MARKET_RATE, NOW - 10_000)], DEFAULT_POLICY, NOW),
    (e: unknown) => e instanceof GuardError && e.code === 'NOT_ENOUGH_FRESH_FEEDS',
  );
});

test('official feeds that disagree are an error, even with a market', () => {
  const second = feed('fiat2', rateFromPrices(ONE, 110_000_000_000_000n), NOW - 60, 'official'); // EUR at 1.10
  assert.throws(
    () => computeReference([fx(), second, market()], DEFAULT_POLICY, NOW, { maxBasisBps: 1200 }),
    (e: unknown) => e instanceof GuardError && e.code === 'SPREAD_TOO_WIDE',
  );
});

test('too few fresh feeds is an error', () => {
  assert.throws(
    () => computeReference([fx(), feed('market', MARKET_RATE, NOW - 10_000)], DEFAULT_POLICY, NOW),
    (e: unknown) => e instanceof GuardError && e.code === 'NOT_ENOUGH_FRESH_FEEDS',
  );
});

test('a market too far from the official rate is refused, unless the pair allows it', () => {
  const depegged = marketAt('market', 120_000_000_000_000n); // 1.20 vs 1.07: -1083 bps
  assert.throws(
    () => computeReference([fx(), depegged], DEFAULT_POLICY, NOW),
    (e: unknown) => e instanceof GuardError && e.code === 'BASIS_TOO_WIDE',
  );
  const r = computeReference([fx(), depegged], DEFAULT_POLICY, NOW, { maxBasisBps: 1200 });
  assert.equal(r.basisBps, -1083);
  assert.equal(r.rate, rateFromPrices(ONE, 120_000_000_000_000n));
});

test('market feeds that disagree are an error', () => {
  assert.throws(
    () => computeReference([fx(), market(), marketAt('dex', 120_000_000_000_000n)], DEFAULT_POLICY, NOW, { maxBasisBps: 1200 }),
    (e: unknown) => e instanceof GuardError && e.code === 'SPREAD_TOO_WIDE',
  );
});

test('broken and missing feeds are skipped', () => {
  const broken = { ...feed('broken', null, null), error: 'not an oracle' };
  const r = computeReference([broken, feed('jpy', null, null), fx(), market()], DEFAULT_POLICY, NOW);
  assert.equal(r.feedsUsed, 2);
  assert.equal(r.rate, MARKET_RATE);
});

test('an odd number of market feeds takes the middle one', () => {
  const r = computeReference(
    [fx(), market(), marketAt('dex', 107_100_000_000_000n), marketAt('third', 107_150_000_000_000n)],
    DEFAULT_POLICY,
    NOW,
  );
  assert.equal(r.feedsUsed, 4);
  assert.equal(r.rate, rateFromPrices(ONE, 107_150_000_000_000n));
});

test('a market whose latest price jumped from its recent median is refused', () => {
  const calm = feed('dex', MARKET_RATE, NOW - 60, 'market', MARKET_RATE + MARKET_RATE / 200n); // +0.5%
  const r = computeReference([fx(), calm], DEFAULT_POLICY, NOW);
  assert.equal(r.jumpBps, 49);
  const jumped = feed('dex', MARKET_RATE, NOW - 60, 'market', (MARKET_RATE * 104n) / 100n); // +4%
  assert.throws(
    () => computeReference([fx(), jumped], DEFAULT_POLICY, NOW),
    (e: unknown) => e instanceof GuardError && e.code === 'MARKET_MOVING',
  );
  assert.equal(computeReference([fx(), jumped], DEFAULT_POLICY, NOW, { maxJumpBps: 500 }).jumpBps, 399);
});

test('floor applies the tolerance', () => {
  assert.equal(minOut(1_000_000_000n, MEDIAN, 50), 929_039_091n); // 92.9039091 EURC
  // The contract's floor for the default pair, whose reference is the market rate.
  const r = computeReference([fx(), market()], DEFAULT_POLICY, NOW);
  assert.equal(minOut(1_000_000_000n, r.rate, 50), 928_171_641n); // 92.8171641 EURC
});

test('a fair fill passes and a broken-market fill fails', () => {
  const floor = minOut(1_000_000_000n, MEDIAN, 50);
  const fair = 936_177_440n; // mainnet, 2026-12-26
  const bad = 44_380n; // testnet, 2026-12-26
  assert.ok(fair >= floor);
  assert.ok(deviationBps(1_000_000_000n, fair, MEDIAN) > 0);
  assert.ok(bad < floor);
  assert.ok(deviationBps(1_000_000_000n, bad, MEDIAN) < -9_900);
});

test('tolerance above the policy is rejected', () => {
  assert.doesNotThrow(() => checkTolerance(300, DEFAULT_POLICY));
  for (const bad of [301, -1, 1.5, Number.NaN]) {
    assert.throws(() => checkTolerance(bad, DEFAULT_POLICY), (e: unknown) => e instanceof GuardError);
  }
});

test('non-positive amounts are rejected', () => {
  assert.throws(() => minOut(0n, MEDIAN, 50), (e: unknown) => e instanceof GuardError && e.code === 'INVALID_AMOUNT');
  assert.throws(() => deviationBps(-1n, 1n, MEDIAN), (e: unknown) => e instanceof GuardError);
});

test('formatRate prints 14 decimals', () => {
  assert.equal(formatRate(MEDIAN), '0.93370763007392');
  assert.equal(formatRate(RATE_SCALE * 2n), '2.00000000000000');
});
