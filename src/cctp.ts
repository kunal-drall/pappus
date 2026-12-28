// USDC from another chain to a Stellar account with Circle CCTP V2.
//
// Follows Circle's "CCTP on Stellar" reference (checked 2026-12-26):
//  - mintRecipient AND destinationCaller must both be the Stellar CctpForwarder,
//    or the funds are stuck for good;
//  - the final Stellar recipient goes in hookData as a strkey;
//  - message amounts use 6 decimals; Stellar USDC has 7, so 1 unit -> 10 stroops;
//  - G/M recipients need a USDC trustline before the mint, or it fails.

import { Keypair, StrKey, xdr } from '@stellar/stellar-sdk';
import { isNetworkName, network, type NetworkConfig, type NetworkName } from './config.ts';
import { PappusError } from './errors.ts';
import { fromUnits, toUnits } from './amount.ts';
import { encodeApprove, encodeDepositForBurnWithHook, type Hex } from './evm-abi.ts';
import { balanceOf, loadAccount } from './horizon.ts';
import { prepareContractCall, signAndSubmit } from './soroban.ts';

export interface SourceChain {
  name: string;
  network: NetworkName;
  domain: number;
  usdc: string;
  tokenMessenger: string;
}

// From developers.circle.com/cctp/references/contract-addresses and
// stablecoins/usdc-contract-addresses (testnet). Mainnet sources come next.
const TESTNET_TOKEN_MESSENGER_V2 = '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA';

export const SOURCE_CHAINS: Record<string, SourceChain> = {
  'ethereum-sepolia': {
    name: 'Ethereum Sepolia',
    network: 'testnet',
    domain: 0,
    usdc: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
    tokenMessenger: TESTNET_TOKEN_MESSENGER_V2,
  },
  'base-sepolia': {
    name: 'Base Sepolia',
    network: 'testnet',
    domain: 6,
    usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    tokenMessenger: TESTNET_TOKEN_MESSENGER_V2,
  },
  'arc-testnet': {
    name: 'Arc Testnet',
    network: 'testnet',
    domain: 26,
    usdc: '0x3600000000000000000000000000000000000000',
    tokenMessenger: TESTNET_TOKEN_MESSENGER_V2,
  },
};

const USDC_EVM_DECIMALS = 6;
/** Most messages from one burn that one completion call mints; the rest wait for the next call. */
export const MAX_MESSAGES_PER_CALL = 10;
const STANDARD_TRANSFER = 2000; // finality threshold; Fast Transfer isn't offered to Stellar
const DEFAULT_MAX_FEE = 500n; // 0.0005 USDC, as in Circle's Stellar quickstart

/** Stellar contract strkey (C...) -> 0x-prefixed bytes32. */
export function contractToBytes32(strkey: string): Hex {
  if (!StrKey.isValidContract(strkey)) throw new PappusError('INVALID_CONTRACT', `${strkey} is not a contract address`);
  return `0x${Buffer.from(StrKey.decodeContract(strkey)).toString('hex')}`;
}

/** Hook data telling CctpForwarder where to send the minted USDC. */
export function forwarderHookData(recipient: string): Hex {
  const valid =
    StrKey.isValidEd25519PublicKey(recipient) ||
    StrKey.isValidMed25519PublicKey(recipient) ||
    StrKey.isValidContract(recipient);
  if (!valid) throw new PappusError('INVALID_ACCOUNT', 'recipient must be a Stellar G..., M... or C... address');
  const strkey = Buffer.from(recipient, 'utf8');
  const hook = Buffer.alloc(32 + strkey.length); // bytes 0-23 reserved (zero)
  hook.writeUInt32BE(0, 24); // hook version
  hook.writeUInt32BE(strkey.length, 28);
  strkey.copy(hook, 32);
  return `0x${hook.toString('hex')}`;
}

function sourceChain(name: unknown): SourceChain {
  const chain = SOURCE_CHAINS[String(name ?? '')];
  if (!chain) {
    throw new PappusError('UNSUPPORTED_CHAIN', `sourceChain must be one of: ${Object.keys(SOURCE_CHAINS).join(', ')}`);
  }
  return chain;
}

/** The two EVM calls a wallet signs to send USDC to a Stellar account. */
export async function prepareDeposit(input: { sourceChain?: unknown; amount?: unknown; recipient?: unknown; maxFee?: unknown }) {
  const chain = sourceChain(input.sourceChain);
  const net = network(chain.network);
  const recipient = String(input.recipient ?? '');
  if (typeof input.amount !== 'string') throw new PappusError('INVALID_AMOUNT', 'amount must be a decimal string');
  const amount = toUnits(input.amount, USDC_EVM_DECIMALS);
  const maxFee = input.maxFee === undefined ? DEFAULT_MAX_FEE : toUnits(String(input.maxFee), USDC_EVM_DECIMALS, 'maxFee', true);
  if (maxFee >= amount) throw new PappusError('INVALID_FEE', 'maxFee must be smaller than amount');

  const hookData = forwarderHookData(recipient);
  const forwarder = contractToBytes32(net.cctp.forwarder);

  const warnings: string[] = [];
  if (StrKey.isValidEd25519PublicKey(recipient)) {
    const account = await loadAccount(net, recipient);
    if (!account) warnings.push(`${recipient} does not exist on Stellar ${net.name} yet; create it first`);
    else if (balanceOf(account, net.stablecoins.USDC) === null) {
      warnings.push(`${recipient} has no USDC trustline; add one before the mint or it will fail`);
    }
  }

  return {
    sourceChain: chain.name,
    sourceDomain: chain.domain,
    destinationDomain: net.cctp.domain,
    stellarNetwork: net.name,
    recipient,
    forwarder: net.cctp.forwarder,
    amount: fromUnits(amount, USDC_EVM_DECIMALS),
    // Stellar USDC has one more decimal: each 6-decimal unit mints 10 stroops.
    expectedOnStellar: fromUnits(amount * 10n, 7),
    maxFee: fromUnits(maxFee, USDC_EVM_DECIMALS),
    calls: [
      {
        step: 'approve',
        chain: chain.name,
        to: chain.usdc,
        data: encodeApprove(chain.tokenMessenger, amount),
        value: '0',
      },
      {
        step: 'depositForBurnWithHook',
        chain: chain.name,
        to: chain.tokenMessenger,
        data: encodeDepositForBurnWithHook({
          amount,
          destinationDomain: net.cctp.domain,
          mintRecipient: forwarder,
          burnToken: chain.usdc,
          destinationCaller: forwarder,
          maxFee,
          minFinalityThreshold: STANDARD_TRANSFER,
          hookData,
        }),
        value: '0',
        args: { mintRecipient: forwarder, destinationCaller: forwarder, hookData, minFinalityThreshold: STANDARD_TRANSFER },
      },
    ],
    warnings,
    next: 'Send both calls from the EVM wallet, then POST the burn tx hash to /v1/deposits/cctp/complete.',
  };
}

export interface IrisMessage {
  message: string;
  attestation: string;
  status: string;
}

/** The CCTP V2 message header fields Pappus checks (MessageV2: version, source and destination domains, nonce, sender, recipient, destination caller, ...). */
export function messageHeader(hex: string): { destinationDomain: number; nonce: Hex; destinationCaller: Hex } | null {
  const raw = hex.replace(/^0x/, '');
  if (!/^[0-9a-fA-F]*$/.test(raw)) return null;
  const bytes = Buffer.from(raw, 'hex');
  if (bytes.length < 148) return null;
  return {
    destinationDomain: bytes.readUInt32BE(8),
    nonce: `0x${bytes.subarray(12, 44).toString('hex')}`,
    destinationCaller: `0x${bytes.subarray(108, 140).toString('hex')}`,
  };
}

/**
 * One burn transaction can emit several CCTP messages. The ones the forwarder can
 * mint are attested, addressed to Stellar's domain and callable only by the
 * forwarder; messages still awaiting attestation are counted as waiting.
 */
export function forwardable(messages: IrisMessage[], domain: number, forwarder: Hex): { ready: Array<IrisMessage & { nonce: Hex }>; waiting: number } {
  const ready: Array<IrisMessage & { nonce: Hex }> = [];
  let waiting = 0;
  for (const m of messages) {
    if (m.status !== 'complete') {
      waiting += 1;
      continue;
    }
    const header = messageHeader(m.message);
    if (!header || header.destinationDomain !== domain || header.destinationCaller !== forwarder.toLowerCase()) continue;
    ready.push({ ...m, nonce: header.nonce });
  }
  return { ready, waiting };
}

async function fetchMessages(net: NetworkConfig, domain: number, txHash: string): Promise<IrisMessage[]> {
  const url = `${net.cctp.irisUrl}/v2/messages/${domain}?transactionHash=${txHash}`;
  const response = await fetch(url, { headers: { accept: 'application/json' } });
  if (response.status === 404) return [];
  if (!response.ok) throw new PappusError('ATTESTATION_ERROR', `Circle attestation API returned ${response.status}`, 502);
  const body = (await response.json()) as { messages?: IrisMessage[] };
  return Array.isArray(body.messages) ? body.messages : [];
}

const hexBytes = (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hex.replace(/^0x/, ''), 'hex'));

/**
 * Finish a deposit on Stellar by calling CctpForwarder.mint_and_forward.
 * With PAPPUS_RELAYER_SECRET set (testnet), the API pays the fee and submits;
 * otherwise it returns a prepared transaction for `submitter` to sign.
 */
export async function completeDeposit(input: { sourceChain?: unknown; txHash?: unknown; submitter?: unknown }) {
  const chain = sourceChain(input.sourceChain);
  const net = network(chain.network);
  const txHash = String(input.txHash ?? '');
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) throw new PappusError('INVALID_HASH', 'txHash must be a 0x-prefixed EVM tx hash');

  const messages = await fetchMessages(net, chain.domain, txHash);
  const found = forwardable(messages, net.cctp.domain, contractToBytes32(net.cctp.forwarder));
  const ready = found.ready.slice(0, MAX_MESSAGES_PER_CALL);
  const waiting = found.waiting + (found.ready.length - ready.length);
  if (ready.length === 0) {
    if (messages.length > 0 && waiting === 0) {
      throw new PappusError('NO_STELLAR_MESSAGE', 'this burn has no CCTP message for the Stellar forwarder to mint', 422);
    }
    return { status: 'pending', detail: 'Circle has not attested this burn yet; Standard Transfers take several minutes. Retry shortly.' };
  }
  const argsFor = (m: IrisMessage) => [hexBytes(m.message), hexBytes(m.attestation)];
  const more = waiting > 0 ? ` ${waiting} more message${waiting === 1 ? ' is' : 's are'} still awaiting attestation; retry for ${waiting === 1 ? 'it' : 'them'}.` : '';

  const relayerSecret = process.env.PAPPUS_RELAYER_SECRET?.trim();
  if (relayerSecret && isNetworkName(net.name) && net.name === 'testnet') {
    const relayer = Keypair.fromSecret(relayerSecret);
    const results: Array<{ nonce: Hex; status: 'forwarded'; stellarTxHash: string; explorer: string } | { nonce: Hex; status: 'failed'; error: { code: string; message: string } }> = [];
    let firstError: unknown = null;
    for (const m of ready) {
      try {
        const tx = await prepareContractCall(net, relayer.publicKey(), net.cctp.forwarder, 'mint_and_forward', argsFor(m));
        const result = await signAndSubmit(net, tx, relayer);
        results.push({ nonce: m.nonce, status: 'forwarded', stellarTxHash: result.hash, explorer: `${net.explorerUrl}/tx/${result.hash}` });
      } catch (error) {
        if (!(error instanceof PappusError)) throw error;
        firstError ??= error;
        results.push({ nonce: m.nonce, status: 'failed', error: { code: error.code, message: error.message } });
      }
    }
    const sent = results.find((r) => r.status === 'forwarded');
    // A single message that can't be minted (already minted, say) is an error, as before.
    if (!sent) throw firstError;
    return { status: 'forwarded', stellarTxHash: sent.stellarTxHash, explorer: sent.explorer, messages: results, waiting, ...(more ? { detail: more.trim() } : {}) };
  }

  const submitter = String(input.submitter ?? '');
  if (!StrKey.isValidEd25519PublicKey(submitter)) {
    throw new PappusError('SUBMITTER_REQUIRED', 'no relayer configured: pass submitter (G...) to get a transaction to sign');
  }
  const transactions: Array<{ nonce: Hex; xdr: string }> = [];
  for (const m of ready) {
    const tx = await prepareContractCall(net, submitter, net.cctp.forwarder, 'mint_and_forward', argsFor(m));
    transactions.push({ nonce: m.nonce, xdr: tx.toXDR() });
  }
  return {
    status: 'ready_to_submit',
    xdr: transactions[0].xdr,
    transactions,
    waiting,
    networkPassphrase: net.passphrase,
    next: `Sign ${transactions.length === 1 ? 'it' : 'each transaction'} with the submitter account and POST to /v1/transactions.${more}`,
  };
}
