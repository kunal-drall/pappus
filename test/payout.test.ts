// Anchor terms and the simulated payout use decimal strings and bigint stroops, never JS numbers.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { anchorAmount } from '../src/corridors.ts';
import { payoutFee } from '../src/simulation.ts';

test('anchor amounts become 7-decimal strings', () => {
  assert.equal(anchorAmount(10), '10.0000000');
  assert.equal(anchorAmount(0.1), '0.1000000');
  assert.equal(anchorAmount(1e21), '1000000000000000000000.0000000');
  for (const bad of [undefined, null, -1, Number.NaN, Number.POSITIVE_INFINITY, '10']) assert.equal(anchorAmount(bad), null);
});

test('the payout fee is fixed plus a percentage of what arrived, rounded down', () => {
  const received = 10_000_000_000n; // 1,000.0000000
  assert.equal(payoutFee(received, '10.0000000', 0.5), 150_000_000n); // 10 + 0.5% of 1,000 = 15
  assert.equal(payoutFee(received, null, 1.25), 125_000_000n);
  assert.equal(payoutFee(3n, null, 0.5), 0n);
  assert.equal(payoutFee(received, null, null), null);
});
