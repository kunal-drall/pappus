// The testnet faucet: which coins a wallet is sent, and the trustlines it is asked to sign.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, Networks, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { network } from '../src/config.ts';
import { ownCoins, trustlinesXdr, walletCoins, WALLET_MINT } from '../src/faucet.ts';

const net = network('testnet');
const issuer = net.stablecoins.ARS?.issuer ?? '';

test('a wallet gets USDC and each of Pappus’s own test coins, and only those are minted', () => {
  const coins = walletCoins(net, issuer);
  assert.equal(coins[0], net.stablecoins.USDC, 'USDC comes from the relayer, never minted');
  assert.deepEqual(coins.slice(1).map((c) => c.code), WALLET_MINT.map(([code]) => code).filter((c) => ownCoins(net, issuer).has(c)));
  for (const coin of coins.slice(1)) assert.equal(coin.issuer, issuer);
  // Circle's USDC and anyone else's coins are never Pappus's to mint.
  assert.equal(ownCoins(net, issuer).has('USDC'), false);
  assert.equal(ownCoins(net, Keypair.random().publicKey()).size, 0);
});

test('the trustlines come in one transaction for the wallet to sign', () => {
  const account = Keypair.random().publicKey();
  const coins = walletCoins(net, issuer);
  const tx = TransactionBuilder.fromXDR(trustlinesXdr(net, account, { sequence: '41', balances: [] }, coins), Networks.TESTNET) as Transaction;
  assert.equal(tx.source, account);
  assert.equal(tx.sequence, '42');
  assert.deepEqual(
    tx.operations.map((op) => (op.type === 'changeTrust' && 'code' in op.line ? op.line.code : op.type)),
    coins.map((c) => c.code),
  );
});
