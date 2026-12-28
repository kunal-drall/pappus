// The wallet overview: balances valued at the oracle's rate and operations described in
// the account's own terms, with Horizon and the oracle stood in for.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Address, Keypair, scValToNative, type xdr } from '@stellar/stellar-sdk';

const POOL = 'CBRD7235BBUCYNZIQQS6PJGETJPFQYLQLQWWYLX4D35BTZ3OGH57RAXQ';
const BRL_POOL = 'CCY2ENIV72K2RZJZGVQRKJ4BBTR7M35EQT3XU2L4FUCLFLCY5DFZ5CLP';
const ROUTER = 'CBLFWJCSQT3EI7PGNKEMP7F4ISOSA6WJAO3EUEHMSCN3SPHSI5XNQ35N';
process.env.PAPPUS_TESTNET_SWAP_POOLS = `ARS=${POOL},BRL=${BRL_POOL}`;
process.env.PAPPUS_TESTNET_SWAP_ROUTER = ROUTER;

const { walletChain, walletOverview, describe, forgetRates } = await import('../src/wallet.ts');
const { network } = await import('../src/config.ts');

type Loose = any;
const net = network('testnet');
const me = Keypair.random().publicKey();
const supplier = Keypair.random().publicKey();
const ONE = 10n ** 14n;
const usdc = net.stablecoins.USDC;
const ars = net.stablecoins.ARS;
const brl = net.swapCoins.BRL;
const param = (contract: string) => ({ type: 'Address', value: new Address(contract).toScVal().toXDR('base64') });
const op = (fields: Loose) => ({ id: String(Math.random()), created_at: '2026-12-28T12:00:00Z', transaction_hash: 'ab'.repeat(32), transaction_successful: true, ...fields });

let account: Loose;
let records: Loose[];
let reads = 0;

beforeEach(() => {
  forgetRates();
  reads = 0;
  account = {
    sequence: '1',
    balances: [
      { asset_type: 'native', balance: '9999.0000000' },
      { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: usdc.issuer, balance: '100.0000000' },
      { asset_type: 'credit_alphanum4', asset_code: 'ARS', asset_issuer: ars?.issuer, balance: '160000.0000000' },
      { asset_type: 'credit_alphanum4', asset_code: 'BRL', asset_issuer: brl.issuer, balance: '55.0000000' },
      { asset_type: 'credit_alphanum4', asset_code: 'ARS', asset_issuer: Keypair.random().publicKey(), balance: '5.0000000' },
    ],
  };
  records = [];
  walletChain.account = (async () => account) as typeof walletChain.account;
  walletChain.operations = (async () => ({ _embedded: { records } })) as typeof walletChain.operations;
  walletChain.read = (async (_net: unknown, _contract: string, _method: string, args: xdr.ScVal[]) => {
    reads++;
    const code = (scValToNative(args[0]) as string[])[1];
    // 1,600 pesos and 5.50 reais to the dollar.
    return { price: code === 'ARS' ? ONE / 1_600n : code === 'BRL' ? (ONE * 100n) / 550n : ONE, timestamp: 1n };
  }) as typeof walletChain.read;
});

test('balances are valued in dollars at the oracle rate, most valuable first', async () => {
  const w = (await walletOverview(me, {})) as Loose;
  assert.equal(w.exists, true);
  assert.deepEqual(
    w.balances.map((b: Loose) => [b.asset, b.amount, b.usd]),
    [
      ['USDC', '100.0000000', '100.0000000'],
      ['ARS', '160000.0000000', '100.0000000'],
      ['BRL', '55.0000000', '9.9999999'], // the oracle's integer price rounds the real a hair dear
      ['XLM', '9999.0000000', null],
      ['ARS', '5.0000000', null],
    ],
  );
  assert.equal(w.totalUsd, '210.00');
  assert.equal(w.balances[1].perUsd, '1600');
  assert.equal(w.balances[1].name, 'Argentine peso');
  assert.equal(w.balances[4].known, false, 'a coin from another issuer is shown but not priced');
  // Rates are cached: a second look reads the oracle no more.
  const before = reads;
  await walletOverview(me, {});
  assert.equal(reads, before);
});

test('a dropped oracle read is tried again, and a failure is not remembered', async () => {
  const real = walletChain.read;
  let drops = 3; // both tries on the first look, and the first try on the second
  walletChain.read = (async (...args: Parameters<typeof walletChain.read>) => {
    if (drops-- > 0) throw new Error('fetch failed');
    return real(...args);
  }) as typeof walletChain.read;
  try {
    account.balances = account.balances.filter((b: Loose) => b.asset_code === 'ARS' && b.asset_issuer === ars?.issuer);
    let w = (await walletOverview(me, {})) as Loose;
    assert.equal(w.balances[0].usd, null, 'two dropped reads leave it unpriced this time');
    w = (await walletOverview(me, {})) as Loose;
    assert.equal(w.balances[0].usd, '100.0000000', 'and the next look prices it');
  } finally {
    walletChain.read = real;
  }
});

test('an account that does not exist yet is empty, not an error', async () => {
  account = null;
  const w = (await walletOverview(me, {})) as Loose;
  assert.deepEqual([w.exists, w.balances, w.activity, w.totalUsd], [false, [], [], '0.00']);
  await assert.rejects(walletOverview('GABC', {}), /G\.\.\. Stellar account/);
});

test('operations read as converted, paid, received and locked', () => {
  const convertOnBook = describe(net, me, op({ type: 'path_payment_strict_send', from: me, to: me, source_asset_code: 'USDC', source_amount: '10.0000000', asset_code: 'ARS', amount: '16261.9349530' }));
  assert.equal(convertOnBook?.kind, 'convert');
  assert.equal(convertOnBook?.venue, 'stellar_dex');
  assert.deepEqual([convertOnBook?.sent, convertOnBook?.received], [{ asset: 'USDC', amount: '10.0000000' }, { asset: 'ARS', amount: '16261.9349530' }]);

  const paidOnBook = describe(net, me, op({ type: 'path_payment_strict_receive', from: me, to: supplier, source_asset_code: 'USDC', source_amount: '9.8', asset_code: 'ARS', amount: '16000' }));
  assert.deepEqual([paidOnBook?.kind, paidOnBook?.counterparty, paidOnBook?.delivered?.amount], ['pay', supplier, '16000.0000000']);

  // Through the router: the account's pesos go in and the supplier's reais come out.
  const routed = describe(
    net,
    me,
    op({
      type: 'invoke_host_function',
      parameters: [param(ROUTER)],
      asset_balance_changes: [
        { asset_type: 'credit_alphanum4', asset_code: 'ARS', type: 'transfer', from: me, to: ROUTER, amount: '5000.0000000' },
        { asset_type: 'credit_alphanum4', asset_code: 'USDC', type: 'transfer', from: POOL, to: ROUTER, amount: '3.0584178' },
        { asset_type: 'credit_alphanum4', asset_code: 'BRL', type: 'transfer', from: BRL_POOL, to: ROUTER, amount: '17.2257256' },
        { asset_type: 'credit_alphanum4', asset_code: 'BRL', type: 'transfer', from: ROUTER, to: supplier, amount: '17.2257256' },
      ],
    }),
  );
  assert.deepEqual([routed?.kind, routed?.venue, routed?.counterparty, routed?.sent?.asset, routed?.delivered], ['pay', 'fx_pool', supplier, 'ARS', { asset: 'BRL', amount: '17.2257256' }]);

  const pooled = describe(
    net,
    me,
    op({
      type: 'invoke_host_function',
      parameters: [param(POOL)],
      asset_balance_changes: [
        { asset_type: 'credit_alphanum4', asset_code: 'USDC', type: 'transfer', from: me, to: POOL, amount: '2.0000000' },
        { asset_type: 'credit_alphanum4', asset_code: 'ARS', type: 'transfer', from: POOL, to: me, amount: '3190.0000000' },
      ],
    }),
  );
  assert.deepEqual([pooled?.kind, pooled?.received?.asset], ['convert', 'ARS']);

  const locked = describe(
    net,
    me,
    op({ type: 'invoke_host_function', parameters: [param(net.hedgeContract!)], asset_balance_changes: [{ asset_type: 'credit_alphanum4', asset_code: 'USDC', type: 'transfer', from: me, to: net.hedgeContract, amount: '100' }] }),
  );
  assert.equal(locked?.kind, 'rate_lock');

  const received = describe(net, me, op({ type: 'payment', from: supplier, to: me, asset_code: 'USDC', amount: '25' }));
  assert.deepEqual([received?.kind, received?.counterparty], ['receive', supplier]);
  assert.equal(describe(net, me, op({ type: 'change_trust', trustor: me, asset_code: 'ARS', limit: '922337203685.4775807' }))?.kind, 'trustline');
  assert.equal(describe(net, me, op({ type: 'change_trust', trustor: me, asset_code: 'ARS', limit: '0.0000000' })), null);
  assert.equal(describe(net, me, op({ type: 'create_account', account: me, funder: supplier, starting_balance: '10000' }))?.kind, 'funded');
  assert.equal(describe(net, me, op({ type: 'set_options' })), null);
  assert.equal(describe(net, me, op({ type: 'payment', from: me, to: supplier, asset_type: 'native', amount: '1', transaction_successful: false }))?.successful, false);
});

test('the overview carries the newest activity first, as Horizon gives it', async () => {
  records = [
    op({ type: 'payment', from: supplier, to: me, asset_code: 'USDC', amount: '25' }),
    op({ type: 'set_options' }),
    op({ type: 'create_account', account: me, funder: supplier, starting_balance: '10000' }),
  ];
  const w = (await walletOverview(me, {})) as Loose;
  assert.deepEqual(w.activity.map((a: Loose) => a.kind), ['receive', 'funded']);
});
