// Testnet faucet: money to try Pappus with, in one click.
//
// Dollars are Circle's testnet USDC, which Pappus can't mint: the relayer sends from
// what it holds and keeps a reserve. Pesos, reais and the Treasury coin are Pappus's own
// test coins (ARS, BRL, MXN, tUSDY), minted on the spot by the simulator's test issuer, so
// the faucet never waits on a DEX or Circle's faucet to have something to give.
//
//   a Stellar wallet (G...)   opened with Friendbot if it's new; asked once to sign the
//                             trustlines it lacks; then sent 10 USDC, 20,000 ARS, 60 BRL,
//                             200 MXN and 10 tUSDY (the test Treasury coin) in one transaction
//   a Pappus Account (C...)   25 USDC, 5 XLM and 40,000 ARS (contracts need no trustlines)

import { Account, Address, Asset, Operation, StrKey, TransactionBuilder, nativeToScVal, type Transaction } from '@stellar/stellar-sdk';
import type { NetworkConfig, Stablecoin } from './config.ts';
import { PappusError } from './errors.ts';
import { fromStroops, toStroops } from './amount.ts';
import { balanceOf, loadAccount, type AccountInfo } from './horizon.ts';
import { invokeTx, relayer, requirePappusAccount, testnet, tokenContract } from './account.ts';
import { simKeys } from './simulation.ts';
import { rpcServer, signAndSubmit, simulateRead } from './soroban.ts';

const HOUR_MS = 60 * 60 * 1000;
const lastDrip = new Map<string, number>();

/** What a wallet gets of Pappus's own test coins, about $10 to $12 of each. */
export const WALLET_MINT: Array<[string, string]> = [
  ['ARS', '20000'],
  ['BRL', '60'],
  ['MXN', '200'],
  // The Treasury coin, about $11.60: what a business holds instead of idle dollars, and pays from.
  ['tUSDY', '10'],
];
const WALLET_USDC = '10';
const ACCOUNT_USDC = '25';
const ACCOUNT_XLM = '5';
const ACCOUNT_MINT: [string, string] = ['ARS', '40000'];
/** USDC the relayer keeps back: it also stocks pools and pays for demos. */
const USDC_RESERVE = toStroops('100');
const FRIENDBOT = 'https://friendbot.stellar.org';

const label = (account: string) => `${account.slice(0, 4)}…${account.slice(-4)}`;

function checkRate(account: string, now = Date.now()) {
  const waitMs = (lastDrip.get(account) ?? 0) + HOUR_MS - now;
  if (waitMs > 0) {
    const retryAfterSec = Math.ceil(waitMs / 1000);
    throw new PappusError('RATE_LIMITED', `one faucet drip per account per hour; try again in ${Math.ceil(retryAfterSec / 60)} min`, 429, { retryAfterSec });
  }
}

/** Pappus's own test coins on this network, by code: the ones its test issuer can mint. */
export function ownCoins(net: NetworkConfig, issuer: string): Map<string, Stablecoin> {
  const coins = new Map<string, Stablecoin>();
  for (const coin of [...Object.values(net.stablecoins), ...Object.values(net.swapCoins)]) {
    if (coin.simulated && coin.issuer === issuer) coins.set(coin.code, coin);
  }
  return coins;
}

/** The coins a wallet is sent: USDC, then each of Pappus's own coins the network has. */
export function walletCoins(net: NetworkConfig, issuer: string): Stablecoin[] {
  const own = ownCoins(net, issuer);
  return [net.stablecoins.USDC, ...WALLET_MINT.map(([code]) => own.get(code)).filter((c): c is Stablecoin => !!c)];
}

/** One transaction adding every trustline the wallet lacks, for it to sign. */
export function trustlinesXdr(net: NetworkConfig, account: string, info: AccountInfo, coins: Stablecoin[]): string {
  const builder = new TransactionBuilder(new Account(account, info.sequence), { fee: '10000', networkPassphrase: net.passphrase });
  for (const coin of coins) builder.addOperation(Operation.changeTrust({ asset: new Asset(coin.code, coin.issuer) }));
  return builder.setTimeout(300).build().toXDR();
}

async function relayerUsdc(net: NetworkConfig, payer: string): Promise<bigint> {
  const raw = await simulateRead(net, tokenContract(net, 'USDC'), 'balance', [new Address(payer).toScVal()]).catch(() => 0n);
  return BigInt(raw as bigint);
}

/** Open a new testnet account with Friendbot, then read it back. */
async function openWithFriendbot(net: NetworkConfig, account: string): Promise<AccountInfo> {
  const res = await fetch(`${FRIENDBOT}/?addr=${encodeURIComponent(account)}`).catch(() => null);
  if (!res || (!res.ok && res.status !== 400)) {
    throw new PappusError('UPSTREAM_UNAVAILABLE', 'Friendbot didn’t open the account just now; try again shortly', 502, { retryAfterSec: 10 });
  }
  for (let i = 0; i < 5; i++) {
    const info = await loadAccount(net, account);
    if (info) return info;
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new PappusError('UPSTREAM_UNAVAILABLE', 'the new account isn’t visible yet; try again in a few seconds', 502, { retryAfterSec: 5 });
}

export async function faucet(input: { network?: unknown; account?: unknown }) {
  const net = testnet(input.network);
  const account = String(input.account ?? '');
  if (StrKey.isValidEd25519PublicKey(account)) return walletFaucet(net, account);
  if (StrKey.isValidContract(account)) return accountFaucet(net, account);
  throw new PappusError('INVALID_ACCOUNT', 'account must be a G... Stellar wallet or a C... Pappus Account');
}

async function walletFaucet(net: NetworkConfig, account: string) {
  checkRate(account);
  const payer = relayer(net);
  const { issuer } = simKeys();
  let info = await loadAccount(net, account);
  const opened = !info;
  if (!info) info = await openWithFriendbot(net, account);

  const coins = walletCoins(net, issuer.publicKey());
  const missing = coins.filter((c) => balanceOf(info, c) === null);
  if (missing.length) {
    const codes = missing.map((c) => c.code);
    throw new PappusError(
      'TRUSTLINE_REQUIRED',
      `${label(account)} can't hold ${codes.join(', ')} yet: sign details.xdr (it adds them), submit it, then ask again`,
      409,
      { assets: codes, xdr: trustlinesXdr(net, account, info, missing), networkPassphrase: net.passphrase, opened },
    );
  }

  const sent: Array<{ asset: string; amount: string }> = [];
  const ops = [];
  const own = ownCoins(net, issuer.publicKey());
  const usdc = net.stablecoins.USDC;
  const dollars = (await relayerUsdc(net, payer.publicKey())) >= USDC_RESERVE + toStroops(WALLET_USDC);
  if (dollars) {
    ops.push(Operation.payment({ destination: account, asset: new Asset(usdc.code, usdc.issuer), amount: WALLET_USDC }));
    sent.push({ asset: 'USDC', amount: WALLET_USDC });
  }
  for (const [code, amount] of WALLET_MINT) {
    const coin = own.get(code);
    if (!coin) continue;
    // A payment from the issuer mints the coin.
    ops.push(Operation.payment({ source: issuer.publicKey(), destination: account, asset: new Asset(coin.code, coin.issuer), amount }));
    sent.push({ asset: code, amount });
  }
  if (!ops.length) throw new PappusError('FAUCET_EMPTY', 'the faucet has nothing to send right now', 503);

  const server = rpcServer(net);
  const builder = new TransactionBuilder(await server.getAccount(payer.publicKey()), { fee: '10000', networkPassphrase: net.passphrase });
  for (const op of ops) builder.addOperation(op);
  const tx = builder.setTimeout(120).build();
  if (sent.some((s) => s.asset !== 'USDC')) tx.sign(issuer);
  const result = await signAndSubmit(net, tx, payer);
  lastDrip.set(account, Date.now());
  return {
    network: net.name,
    account,
    opened,
    sent,
    ...(dollars ? {} : { note: 'The faucet is out of test USDC for now; get some at faucet.circle.com (Stellar testnet), or convert the pesos and reais.' }),
    hash: result.hash,
    explorer: `${net.explorerUrl}/tx/${result.hash}`,
  };
}

async function accountFaucet(net: NetworkConfig, account: string) {
  checkRate(account);
  await requirePappusAccount(net, account);
  const payer = relayer(net);
  const { issuer } = simKeys();
  const server = rpcServer(net);
  const transfer = async (signer: typeof payer, contract: string, fn: 'transfer' | 'mint', amount: string) => {
    const args = fn === 'mint' ? [new Address(account).toScVal()] : [new Address(signer.publicKey()).toScVal(), new Address(account).toScVal()];
    args.push(nativeToScVal(toStroops(amount), { type: 'i128' }));
    const tx = (await server.prepareTransaction(invokeTx(net, await server.getAccount(signer.publicKey()), { contract, fn, args }, []))) as Transaction;
    return (await signAndSubmit(net, tx, signer)).hash;
  };

  const sent: Array<{ asset: string; amount: string; hash: string }> = [];
  const usdc = net.stablecoins.USDC;
  const held = await relayerUsdc(net, payer.publicKey());
  lastDrip.set(account, Date.now());
  try {
    if (held >= toStroops(ACCOUNT_USDC)) {
      sent.push({ asset: `${usdc.code}:${usdc.issuer}`, amount: ACCOUNT_USDC, hash: await transfer(payer, tokenContract(net, 'USDC'), 'transfer', ACCOUNT_USDC) });
    }
    sent.push({ asset: 'XLM', amount: ACCOUNT_XLM, hash: await transfer(payer, tokenContract(net, 'XLM'), 'transfer', ACCOUNT_XLM) });
    const [code, amount] = ACCOUNT_MINT;
    const coin = ownCoins(net, issuer.publicKey()).get(code);
    if (coin) {
      // The issuer is the coin's admin: mint straight to the account.
      const contract = new Asset(coin.code, coin.issuer).contractId(net.passphrase);
      sent.push({ asset: `${coin.code}:${coin.issuer}`, amount, hash: await transfer(issuer, contract, 'mint', amount) });
    }
  } catch (error) {
    if (!sent.length) lastDrip.delete(account);
    throw error;
  }
  const hash = sent[0].hash;
  return {
    network: net.name,
    account,
    sent,
    ...(held >= toStroops(ACCOUNT_USDC) ? {} : { note: `The faucet is out of test USDC for now (it holds ${fromStroops(held)}); it sent XLM and test ARS.` }),
    hash,
    explorer: `${net.explorerUrl}/tx/${hash}`,
  };
}
