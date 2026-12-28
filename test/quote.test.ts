import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { fromStroops, toStroops } from '../src/amount.ts';
import { network } from '../src/config.ts';
import { PappusError } from '../src/errors.ts';
import { RATE_SCALE } from '../src/guard.ts';
import { buildGuardedPathPayment, fallbackFloor, fallbackSlippage } from '../src/payments.ts';
import { evaluateRoutes, parseQuoteInput, splitFee } from '../src/quote.ts';

const reference = { rate: 93_370_763_007_392n, feedsUsed: 2, spreadBps: 18, oldestTimestamp: 0, marketRate: null, officialRate: null, basisBps: null, jumpBps: null };

test('amounts round-trip and reject bad input', () => {
  assert.equal(toStroops('100'), 1_000_000_000n);
  assert.equal(toStroops('0.0000001'), 1n);
  assert.equal(fromStroops(929_039_091n), '92.9039091');
  for (const bad of ['', '0', '-1', '1e5', '1.12345678', 'abc', ' 1. ']) {
    assert.throws(() => toStroops(bad), PappusError, bad);
  }
});

test('routes are scored against the reference and the best safe one is picked', () => {
  const amountIn = 1_000_000_000n;
  const routes = [
    { venue: 'bad', amountOut: 44_380n, path: [] },
    { venue: 'fair', amountOut: 936_177_440n, path: [] },
    { venue: 'slightly-low', amountOut: 930_000_000n, path: [] },
  ];
  const r = evaluateRoutes(routes, amountIn, reference, 50);
  assert.equal(r.minOut, 929_039_091n);
  assert.deepEqual(r.routes.map((x) => x.venue), ['fair', 'slightly-low', 'bad']);
  assert.deepEqual(r.routes.map((x) => x.safe), [true, true, false]);
  assert.equal(r.best?.venue, 'fair');
  assert.equal(r.routes[0].rate, (936_177_440n * RATE_SCALE) / amountIn);
});

test('no safe route when every route is below the floor', () => {
  const r = evaluateRoutes([{ venue: 'bad', amountOut: 44_380n, path: [] }], 1_000_000_000n, reference, 50);
  assert.equal(r.best, null);
  assert.equal(r.routes[0].safe, false);
});

test('without a reference nothing is safe', () => {
  const r = evaluateRoutes([{ venue: 'fair', amountOut: 936_177_440n, path: [] }], 1_000_000_000n, null, 50);
  assert.equal(r.minOut, null);
  assert.equal(r.best, null);
});

test('integrator fee is taken from the amount sent, rounded down', () => {
  assert.deepEqual(splitFee(1_000_000_000n, 30), { fee: 3_000_000n, netIn: 997_000_000n });
  assert.deepEqual(splitFee(333n, 30), { fee: 0n, netIn: 333n });
  assert.deepEqual(splitFee(1_000_000_000n, 0), { fee: 0n, netIn: 1_000_000_000n });
});

test('quote input is validated', () => {
  const ok = parseQuoteInput({ network: 'mainnet', from: 'USDC', to: 'EURC', amount: '10', feeBps: 25 });
  assert.equal(ok.net.name, 'mainnet');
  assert.equal(ok.amountIn, 100_000_000n);
  assert.equal(ok.toleranceBps, 50);
  assert.equal(ok.feeBps, 25);
  const bad: Array<[Record<string, unknown>, string]> = [
    [{ network: 'devnet', from: 'USDC', to: 'EURC', amount: '1' }, 'INVALID_NETWORK'],
    [{ from: 'USDC', to: 'XYZ', amount: '1' }, 'UNSUPPORTED_ASSET'],
    [{ from: 'USDC', to: 'USDC', amount: '1' }, 'SAME_ASSET'],
    [{ from: 'USDC', to: 'EURC', amount: 1 }, 'INVALID_AMOUNT'],
    [{ from: 'USDC', to: 'EURC', amount: '1', feeBps: 201 }, 'INVALID_FEE'],
  ];
  for (const [input, code] of bad) {
    assert.throws(() => parseQuoteInput(input), (e: unknown) => e instanceof PappusError && e.code === code, code);
  }
});

test('guarded payment puts the floor in destMin, with the fee in the same transaction', () => {
  const net = network('testnet');
  const source = Keypair.random().publicKey();
  const destination = Keypair.random().publicKey();
  const feeAccount = Keypair.random().publicKey();
  const tx = buildGuardedPathPayment(net, {
    source,
    sequence: '100',
    destination,
    from: net.stablecoins.USDC,
    to: net.stablecoins.EURC,
    amountIn: 997_000_000n,
    fee: { account: feeAccount, amount: 3_000_000n },
    destMin: 926_252_000n,
    path: [{ code: 'XLM', issuer: null }],
    memo: 'invoice-42',
  });
  const parsed = TransactionBuilder.fromXDR(tx.toXDR(), net.passphrase);
  assert.ok('operations' in parsed);
  const [fee, swap] = parsed.operations as [Operation.Payment, Operation.PathPaymentStrictSend];
  assert.equal(fee.type, 'payment');
  assert.equal(fee.destination, feeAccount);
  assert.equal(fee.amount, '0.3000000');
  assert.equal(swap.type, 'pathPaymentStrictSend');
  assert.equal(swap.sendAmount, '99.7000000');
  assert.equal(swap.destMin, '92.6252000');
  assert.equal(swap.destination, destination);
  assert.equal(swap.destAsset.code, 'EURC');
  assert.equal(swap.path.length, 1);
  assert.ok(swap.path[0].isNative());
  assert.equal((parsed as { sequence: string }).sequence, '101');
});

test('a payment the guard refuses goes through the pools only with a floor, on testnet, to a G account', () => {
  const G = Keypair.random().publicKey();
  const refused = (code: string, minOut: string | null = '8000') => new PappusError(code, 'refused', 422, { minOut });
  assert.equal(fallbackFloor({ network: 'testnet' }, G, refused('NO_SAFE_ROUTE')), toStroops('8000'));
  assert.equal(fallbackFloor({ network: 'testnet' }, G, refused('NO_ROUTE')), toStroops('8000'));
  assert.equal(fallbackFloor({ network: 'testnet' }, G, refused('NO_REFERENCE')), null, 'no reference, nothing to hold the pools to');
  assert.equal(fallbackFloor({ network: 'testnet' }, G, refused('NO_ROUTE', null)), null);
  assert.equal(fallbackFloor({ network: 'mainnet' }, G, refused('NO_ROUTE')), null, 'the pools are on testnet');
  assert.equal(fallbackFloor({}, G, refused('NO_ROUTE')), null, 'payments default to mainnet');
  const muxed = 'M' + 'A'.repeat(68);
  assert.equal(fallbackFloor({ network: 'testnet' }, muxed, refused('NO_ROUTE')), null);
  assert.equal(fallbackFloor({ network: 'testnet' }, G, new Error('boom')), null);
});

test('the pools pay at least the floor: their minimum leaves up to 0.5% room and never goes under it', () => {
  assert.equal(fallbackSlippage(toStroops('8123'), toStroops('8000')), '0.50');
  assert.equal(fallbackSlippage(toStroops('8010'), toStroops('8000')), '0.12');
  assert.equal(fallbackSlippage(toStroops('8000'), toStroops('8000')), '0.00');
  assert.equal(fallbackSlippage(toStroops('7999'), toStroops('8000')), null);
  for (const [out, floor] of [['8123', '8000'], ['8010', '8000'], ['10', '9.99']]) {
    const bps = BigInt(Math.round(Number(fallbackSlippage(toStroops(out), toStroops(floor))) * 100));
    assert.ok((toStroops(out) * (10_000n - bps)) / 10_000n >= toStroops(floor), `${out} over ${floor}`);
  }
});
