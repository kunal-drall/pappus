// Quote ids: signed by the server, tamper-evident, and time-limited.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@stellar/stellar-sdk';
import { derivedSecret, readQuote, readToken, signQuote, signToken } from '../src/tokens.ts';
import { PappusError } from '../src/errors.ts';

const now = Math.floor(Date.now() / 1000);
const quote = {
  network: 'mainnet',
  from: 'USDC',
  to: 'EURC',
  amountIn: 1_000_0000000n,
  feeBps: 25,
  toleranceBps: 50,
  minOut: 929_6517994n,
  expiresAt: now + 60,
};

test('a quote id round-trips exactly, bigints included', () => {
  assert.deepEqual(readQuote(signQuote(quote), now), quote);
});

test('changing any byte of a quote id makes it invalid', () => {
  const id = signQuote(quote);
  const [prefix, body, mac] = id.split('.');
  const richer = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), m: '1' })).toString('base64url');
  for (const bad of [`${prefix}.${richer}.${mac}`, `${prefix}.${body}.${mac.slice(0, -2)}AA`, `q2.${body}.${mac}`, 'nonsense', 42]) {
    assert.throws(() => readQuote(bad, now), (e: unknown) => e instanceof PappusError && e.code === 'INVALID_QUOTE');
  }
});

test('an expired quote id is refused with 409', () => {
  const id = signQuote({ ...quote, expiresAt: now - 1 });
  assert.throws(
    () => readQuote(id, now),
    (e: unknown) => e instanceof PappusError && e.code === 'QUOTE_EXPIRED' && e.status === 409,
  );
});

test('tokens are bound to their label', () => {
  const token = signToken('quote', 'q1', { a: 1 });
  assert.deepEqual(readToken('quote', 'q1', token), { a: 1 });
  assert.equal(readToken('apikey', 'q1', token), null);
});

test('secrets derive deterministically from the relayer secret and differ by label', () => {
  const secret = Keypair.random().secret();
  assert.deepEqual(derivedSecret('quote', secret), derivedSecret('quote', secret));
  assert.notDeepEqual(derivedSecret('quote', secret), derivedSecret('apikey', secret));
});
