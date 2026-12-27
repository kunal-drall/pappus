import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@stellar/stellar-sdk';
import { SCENARIOS, classify, offersFor, simKeys, tiersFromOffers } from '../src/simulation.ts';
import { fromStroops } from '../src/amount.ts';

const ARS_PER_USD = 162_782_000_000_000_000n; // 1627.82, scaled by 1e14

test('offers place each tier at its discount with the right depth', () => {
  const [offer] = offersFor(ARS_PER_USD, [{ discountBps: 100, depthUsdc: 1_000 }]);
  // 1% under 1627.82 is 1611.5418 ARS per USDC; 1,000 USDC of depth is 1,611,541.8 ARS
  assert.equal(fromStroops(offer.amount), '1611541.8000000');
  assert.ok(Math.abs(1 / Number(offer.price) - 1611.5418) < 1e-6, offer.price);
});

test('every scenario reads back as itself from the offers it creates', () => {
  for (const [name, scenario] of Object.entries(SCENARIOS)) {
    const offers = offersFor(ARS_PER_USD, scenario.tiers).map((o) => ({ amount: fromStroops(o.amount), price: o.price }));
    const tiers = tiersFromOffers(ARS_PER_USD, offers);
    assert.deepEqual(tiers, scenario.tiers, name);
    assert.equal(classify(tiers), name);
  }
});

test('the scenarios do what they claim against the default 0.5% floor', () => {
  assert.ok(SCENARIOS.healthy.tiers.every((t) => t.discountBps < 50));
  assert.ok(SCENARIOS.thin.tiers[0].discountBps < 50 && SCENARIOS.thin.tiers[1].discountBps > 50);
  assert.ok(SCENARIOS.manipulated.tiers.every((t) => t.discountBps > 50));
  assert.equal(classify([]), 'empty');
});

test('simulator keys are derived from the relayer secret, distinct per role and stable', () => {
  const secret = Keypair.random().secret();
  const a = simKeys(secret);
  const b = simKeys(secret);
  const ids = Object.values(a).map((k) => k.publicKey());
  assert.equal(new Set(ids).size, 4);
  assert.deepEqual(ids, Object.values(b).map((k) => k.publicKey()));
  assert.notDeepEqual(ids, Object.values(simKeys(Keypair.random().secret())).map((k) => k.publicKey()));
});
