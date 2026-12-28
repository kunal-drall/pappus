// FX Reserves: the proof view and the currency exposure netted against rate locks.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { network } from '../src/config.ts';
import { netExposure, reserveView, type OpenLock } from '../src/reserve.ts';

const net = network('testnet');
const UNIT = 10_000_000n;

test('the testnet reserve and its coin are configured like a pool and a pool coin', () => {
  const contract = net.reserves.pMXN;
  assert.ok(contract);
  assert.equal(net.swapPools.pMXN, contract, 'it trades, quotes and routes as a pool');
  const coin = net.swapCoins.pMXN;
  assert.equal(coin.fiat, 'MXN', 'priced by the oracle’s MXN rate');
  assert.equal(coin.reserve, contract);
  assert.notEqual(coin.issuer, net.swapCoins.MXN?.issuer, 'a different issuer from the test MXN the faucet mints');
});

test('rate locks to pay dollars offset the reserve’s short; locks to be paid in dollars add to it', () => {
  const locks: OpenLock[] = [
    { currency: 'MXN', side: 'buy_usd', notional: 60n * UNIT },
    { currency: 'MXN', side: 'sell_usd', notional: 20n * UNIT },
    { currency: 'BRL', side: 'buy_usd', notional: 500n * UNIT },
  ];
  const e = netExposure(100n * UNIT, locks, 'MXN');
  assert.equal(e.reserveOwes, '100.0000000');
  assert.deepEqual(e.locks, { buyUsd: '60.0000000', sellUsd: '20.0000000' });
  assert.equal(e.short, '120.0000000');
  assert.equal(e.long, '60.0000000');
  assert.equal(e.net, '60.0000000');
  assert.equal(e.offsetPercent, '50.00');
  // Locks past the short leave the book long; the offset stops at 100%.
  const over = netExposure(10n * UNIT, [{ currency: 'MXN', side: 'buy_usd', notional: 30n * UNIT }], 'MXN');
  assert.equal(over.net, '-20.0000000');
  assert.equal(over.offsetPercent, '100.00');
  assert.equal(netExposure(0n, [], 'MXN').offsetPercent, null);
});

test('the proof shows the backing, and the issuer as locked only with no key that can sign', () => {
  const backing = { usd: 200n * UNIT, supply: 1_994n * UNIT, liabilities: 99_7000000n, ratio_bps: 20_060n, min_ratio_bps: 12_000, rate: 20n * 10n ** 14n, rate_at: 1_799_827_200n };
  const state = { usd: 200n * UNIT, local: 1_000n * UNIT };
  const view = reserveView(net, 'pMXN', net.reserves.pMXN, backing, state, { masterWeight: 0, signers: 0 }, []);
  assert.equal(view.backing.ratioPercent, '200.60');
  assert.equal(view.backing.floorPercent, '120.00');
  assert.equal(view.backing.rate, '20');
  assert.equal(view.backing.canMint, '1000.0000000');
  assert.equal(view.issuer?.locked, true);
  assert.equal(reserveView(net, 'pMXN', net.reserves.pMXN, backing, state, { masterWeight: 1, signers: 0 }, []).issuer?.locked, false);
  assert.equal(reserveView(net, 'pMXN', net.reserves.pMXN, backing, state, { masterWeight: 0, signers: 1 }, []).issuer?.locked, false);
  assert.equal(reserveView(net, 'pMXN', net.reserves.pMXN, { ...backing, supply: 0n, liabilities: 0n, ratio_bps: null }, state, null, []).backing.ratioPercent, null);
});
