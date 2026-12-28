// Reading an account when Horizon fails: the ledger itself, through Soroban RPC.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@stellar/stellar-sdk';
import { network } from '../src/config.ts';
import { PappusError } from '../src/errors.ts';
import { knownCoins, ledger, loadAccount, type AccountInfo } from '../src/horizon.ts';

const net = network('testnet');
const ID = Keypair.random().publicKey();
const realFetch = globalThis.fetch;
const realLedger = ledger.account;
afterEach(() => {
  globalThis.fetch = realFetch;
  ledger.account = realLedger;
});

const horizon = (status: number, body: unknown = {}) => {
  globalThis.fetch = (async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })) as typeof fetch;
};
const fromLedger: AccountInfo = { sequence: '42', balances: [{ asset_type: 'native', balance: '10.0000000' }] };

test('an account Horizon serves comes from Horizon', async () => {
  horizon(200, { sequence: '7', balances: [] });
  ledger.account = async () => assert.fail('the ledger is read only when Horizon fails');
  assert.deepEqual(await loadAccount(net, ID), { sequence: '7', balances: [] });
});

test('when Horizon fails, the account is read from the ledger', async () => {
  horizon(500);
  ledger.account = async (_net, id) => (id === ID ? fromLedger : null);
  assert.deepEqual(await loadAccount(net, ID), fromLedger);
});

test('an account Horizon says is missing is missing, and a double failure is Horizon’s error', async () => {
  horizon(404);
  ledger.account = async () => assert.fail('a 404 is an answer');
  assert.equal(await loadAccount(net, ID), null);
  horizon(503);
  ledger.account = async () => {
    throw new Error('rpc down');
  };
  await assert.rejects(loadAccount(net, ID), (e) => e instanceof PappusError && e.code === 'HORIZON_ERROR');
});

test('the ledger read covers every coin the network trades, once each', () => {
  const coins = knownCoins(net).map((c) => `${c.code}:${c.issuer}`);
  assert.equal(new Set(coins).size, coins.length);
  for (const code of ['USDC', ...Object.keys(net.swapCoins)]) assert.ok(coins.some((c) => c.startsWith(`${code}:`)), code);
});
