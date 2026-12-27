// A transaction lookup describes the guarded payment inside it, from the envelope and
// result alone. Fixtures are two real testnet payments (see test/fixtures).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { network } from '../src/config.ts';
import { summarizePayment } from '../src/payments.ts';

const fixtures = JSON.parse(readFileSync(new URL('./fixtures/testnet-payments.json', import.meta.url), 'utf8'));
const net = network('testnet');

test('a settled payment shows what was sent, the floor and what arrived', () => {
  const p = summarizePayment(net, fixtures.settled);
  assert.equal(p.outcome, 'settled');
  assert.deepEqual(p.sent, { amount: '5.0000000', asset: 'USDC' });
  assert.deepEqual(p.floor, { amount: '8098.4110502', asset: 'ARS' });
  assert.equal(p.delivered, '8130.9674765');
  assert.equal(p.resultCode, null);
  assert.equal(p.fee, null);
});

test('a payment the market could not fill shows the refusal and nothing delivered', () => {
  const p = summarizePayment(net, fixtures.refused);
  assert.equal(p.outcome, 'refused');
  assert.equal(p.resultCode, 'under_destmin');
  assert.equal(p.delivered, null);
  assert.deepEqual(p.floor, { amount: '9.3001933', asset: 'EURC' });
});
