// Pappus Accounts: smart accounts owned by a post-quantum (ML-DSA-44) key,
// with limited agent keys. See contracts/pq-account (contract v2: spending
// windows anchored at the grant, per-payment caps, recipient allowlists, a
// kill switch, and agents that can retire themselves).
//
// The owner's secret key never reaches this server. The flow is:
//   1. POST /v1/accounts            owner public key -> account created (fee paid by the relayer)
//   2. POST /v1/accounts/:id/calls  what to do -> 32-byte payload to sign
//   3. sign the payload on the device (owner: ML-DSA-44, agent: Ed25519)
//   4. POST /v1/accounts/:id/calls/submit  signature -> transaction hash
//
// The relayer only pays fees. It never signs a transaction a client built: the
// server rebuilds every transaction from an allowlist of actions, and the only
// authorization attached is the account's own, so the relayer's own funds can
// never be moved through this API.

import { createHash } from 'node:crypto';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import {
  Address,
  Asset,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  authorizeEntry,
  hash,
  nativeToScVal,
  rpc,
  xdr,
  type Transaction,
} from '@stellar/stellar-sdk';
import { isNetworkName, network, type NetworkConfig } from './config.ts';
import { isUpstreamFailure, PappusError } from './errors.ts';
import { fromStroops, toStroops } from './amount.ts';
import { rpcServer, signAndSubmit, simulateRead, SimulationError } from './soroban.ts';

export const OWNER_KEY_BYTES = 1312; // ML-DSA-44 public key
export const OWNER_SIG_BYTES = 2420; // ML-DSA-44 signature
const AUTH_VALIDITY_LEDGERS = 120; // ~10 minutes to sign

/** The oldest account contract version with spending periods, caps, recipient lists and revoke_all; see `version()` in the contract. */
export const ACCOUNT_VERSION = 2;
/** The version of the account contract new accounts are created from. */
export const LATEST_ACCOUNT_VERSION = 4;
/** The first version whose agents may swap through the owner's router (set_swaps). */
export const SWAP_VERSION = 4;
/** The first version whose rotate_owner takes a proof from the new key. */
export const ROTATION_PROOF_VERSION = 3;
/** ML-DSA context string of a rotate_owner proof; the contract's ROTATE_CONTEXT. */
export const ROTATE_CONTEXT = new TextEncoder().encode('pappus:rotate_owner');
export const MAX_AGENT_TOKENS = 8;
export const MAX_RECIPIENTS = 8;
export const DEFAULT_PERIOD_HOURS = 24;
const MAX_PERIOD_HOURS = 366 * 24;

/** Contract error number -> API code and message. Numbers never change; new ones are appended. */
export const ACCOUNT_ERRORS: Record<number, [string, string]> = {
  1: ['UNKNOWN_AGENT', 'this agent key is not registered on the account'],
  2: ['AGENT_EXPIRED', 'this agent key has expired'],
  3: ['NOT_ALLOWED', "agent keys can only transfer tokens, swap through the router the owner set, or remove themselves"],
  4: ['TOKEN_NOT_ALLOWED', 'this agent key may not move that token'],
  5: ['LIMIT_EXCEEDED', "this would take the agent over its limit for the current period"],
  6: ['INVALID_AMOUNT', 'amount must be positive'],
  7: [
    'INVALID_AGENT',
    'agent policy needs 1-8 tokens with positive limits (a per-payment cap no higher than the limit), a period of 1 minute to 366 days, at most 8 recipients and a future expiry',
  ],
  8: ['AGENT_REVOKED', 'this agent key was granted before the owner revoked all agents'],
  9: ['RECIPIENT_NOT_ALLOWED', 'this agent key may only pay the recipients on its list'],
  10: ['PER_TX_LIMIT_EXCEEDED', "this payment is larger than the agent's per-payment cap"],
  11: ['NOT_OWN_FUNDS', "agent keys can only move this account's own funds"],
  12: ['POOL_NOT_ALLOWED', 'agent keys can only swap through the router and pools the owner set (set_swaps)'],
  13: ['INVALID_SWAPS', 'set_swaps takes the router and at most 8 pools, not including the router'],
};

export function relayer(net: NetworkConfig): Keypair {
  const secret = process.env.PAPPUS_RELAYER_SECRET?.trim();
  if (!secret || net.name !== 'testnet') {
    throw new PappusError('RELAYER_UNAVAILABLE', 'accounts are available on testnet with a configured relayer (npm run deploy)', 503);
  }
  return Keypair.fromSecret(secret);
}

/** The network for account calls: testnet only in this release. */
export function testnet(value: unknown): NetworkConfig {
  const name = value ?? 'testnet';
  if (!isNetworkName(name)) throw new PappusError('INVALID_NETWORK', 'network must be "testnet" or "mainnet"');
  const net = network(name);
  if (net.name !== 'testnet') throw new PappusError('TESTNET_ONLY', 'accounts are testnet-only in this release');
  return net;
}

function hexBytes(value: unknown, length: number, field: string): Buffer {
  const hex = typeof value === 'string' ? value.replace(/^0x/, '') : '';
  if (!/^[0-9a-fA-F]*$/.test(hex) || hex.length !== length * 2) {
    throw new PappusError('INVALID_KEY', `${field} must be ${length} bytes of hex`);
  }
  return Buffer.from(hex, 'hex');
}

function requireContract(value: string): string {
  if (!StrKey.isValidContract(value)) throw new PappusError('INVALID_ACCOUNT', 'account must be a C... contract address');
  return value;
}

/** Token contract (Stellar Asset Contract) for a coin the network config knows, or XLM. */
export function tokenContract(net: NetworkConfig, code: string): string {
  if (code === 'XLM') return Asset.native().contractId(net.passphrase);
  const coin = net.stablecoins[code];
  if (!coin) throw new PappusError('UNSUPPORTED_ASSET', `token must be XLM or one of: ${Object.keys(net.stablecoins).join(', ')}`);
  return new Asset(coin.code, coin.issuer).contractId(net.passphrase);
}

function tokenCodes(net: NetworkConfig): Map<string, string> {
  const codes = new Map<string, string>();
  for (const code of ['XLM', ...Object.keys(net.stablecoins)]) codes.set(tokenContract(net, code), code);
  return codes;
}

/** Accounts live at an address derived from the owner key, so it is known before creation. */
export function accountAddress(net: NetworkConfig, deployer: string, ownerKey: Buffer): string {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(Buffer.from(net.passphrase)),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({ address: new Address(deployer).toScAddress(), salt: accountSalt(ownerKey) }),
      ),
    }),
  );
  return StrKey.encodeContract(hash(preimage.toXDR()));
}

// v2 accounts live at a new address, so an owner key that made a v1 account can make a v2 one.
const accountSalt = (ownerKey: Buffer) =>
  createHash('sha256').update(`pappus-account-v${ACCOUNT_VERSION}`).update(ownerKey).digest();

async function exists(net: NetworkConfig, account: string): Promise<boolean> {
  try {
    await simulateRead(net, account, 'owner');
    return true;
  } catch (error) {
    if (error instanceof SimulationError) return false;
    throw error;
  }
}

const verifiedAccounts = new Set<string>();

/**
 * True if the contract runs Pappus Account code (this upload or an earlier one).
 * The relayer pays fees and the faucet sends funds only for these: any contract can
 * expose functions named like an account's, but only these behave like one.
 */
export async function isPappusAccount(net: NetworkConfig, account: string): Promise<boolean> {
  const cacheKey = `${net.name}:${account}`;
  if (verifiedAccounts.has(cacheKey)) return true;
  const known = [net.accountWasmHash, ...net.previousAccountWasm].filter((h): h is string => !!h);
  let wasm: string | null = null;
  try {
    const entry = await rpcServer(net).getContractData(account, xdr.ScVal.scvLedgerKeyContractInstance(), rpc.Durability.Persistent);
    const val = entry.val.type === 'contractData' ? entry.val.contractData.val : null;
    const executable = val?.type === 'scvContractInstance' ? val.instance.executable : null;
    wasm = executable?.type === 'contractExecutableWasm' ? Buffer.from(executable.wasmHash.toXDR()).toString('hex') : null;
  } catch (error) {
    if (isUpstreamFailure(error)) throw error;
    return false; // no such contract
  }
  const ok = wasm !== null && known.includes(wasm);
  if (ok) {
    if (verifiedAccounts.size > 50_000) verifiedAccounts.clear();
    verifiedAccounts.add(cacheKey);
  }
  return ok;
}

async function requirePappusAccount(net: NetworkConfig, account: string) {
  if (!(await isPappusAccount(net, account))) throw new PappusError('NOT_FOUND', `no Pappus account at ${account}`, 404);
}

/** Contract version of a Pappus account (1 for accounts made before `version()` existed), or null if there is none. */
async function accountVersion(net: NetworkConfig, account: string): Promise<number | null> {
  try {
    return Number(await simulateRead(net, account, 'version'));
  } catch (error) {
    if (!(error instanceof SimulationError)) throw error;
    return (await exists(net, account)) ? 1 : null;
  }
}

async function requireCurrent(net: NetworkConfig, account: string): Promise<void> {
  const version = await accountVersion(net, account);
  if (version === null) throw new PappusError('NOT_FOUND', `no Pappus account at ${account}`, 404);
  if (version < ACCOUNT_VERSION) {
    throw new PappusError(
      'ACCOUNT_OUTDATED',
      `this account runs version ${version} of the account contract, which lacks spending periods, per-payment caps, recipient lists and revoke_all; create a new account with the same owner key (POST /v1/accounts) and move the funds`,
      409,
      { version, current: ACCOUNT_VERSION },
    );
  }
}

async function requireSwaps(net: NetworkConfig, account: string): Promise<void> {
  const version = await accountVersion(net, account);
  if (version === null) throw new PappusError('NOT_FOUND', `no Pappus account at ${account}`, 404);
  if (version < SWAP_VERSION) {
    throw new PappusError(
      'ACCOUNT_OUTDATED',
      `this account runs version ${version} of the account contract, which can't swap through the FX Router; an account created now (version ${SWAP_VERSION}) can`,
      409,
      { version, current: LATEST_ACCOUNT_VERSION },
    );
  }
}

export async function createAccount(input: { network?: unknown; ownerPublicKey?: unknown }) {
  const net = testnet(input.network);
  if (!net.accountWasmHash) throw new PappusError('NOT_DEPLOYED', 'account contract is not uploaded on this network', 503);
  const ownerKey = hexBytes(input.ownerPublicKey, OWNER_KEY_BYTES, 'ownerPublicKey');
  const payer = relayer(net);
  const address = accountAddress(net, payer.publicKey(), ownerKey);
  if (await exists(net, address)) return { network: net.name, address, created: false, explorer: `${net.explorerUrl}/contract/${address}` };

  const server = rpcServer(net);
  const tx = new TransactionBuilder(await server.getAccount(payer.publicKey()), {
    fee: '1000000',
    networkPassphrase: net.passphrase,
  })
    .addOperation(
      Operation.createCustomContract({
        address: new Address(payer.publicKey()),
        wasmHash: Buffer.from(net.accountWasmHash, 'hex'),
        salt: accountSalt(ownerKey),
        constructorArgs: [xdr.ScVal.scvBytes(ownerKey)],
      }),
    )
    .setTimeout(120)
    .build();
  const result = await signAndSubmit(net, (await server.prepareTransaction(tx)) as Transaction, payer);
  return {
    network: net.name,
    address,
    created: true,
    txHash: result.hash,
    explorer: `${net.explorerUrl}/tx/${result.hash}`,
  };
}

export async function getAccount(netName: unknown, account: string) {
  const net = testnet(netName);
  requireContract(account);
  const version = await accountVersion(net, account);
  if (version === null) throw new PappusError('NOT_FOUND', `no Pappus account at ${account}`, 404);
  const balances: Record<string, string> = {};
  const coins: Array<[string, string]> = [
    ...['XLM', ...Object.keys(net.stablecoins)].map((code): [string, string] => [code, tokenContract(net, code)]),
    ...Object.values(net.swapCoins).map((c): [string, string] => [c.code, new Asset(c.code, c.issuer).contractId(net.passphrase)]),
  ];
  const [, swaps] = await Promise.all([
    Promise.all(
      coins.map(async ([code, contract]) => {
        const raw = await simulateRead(net, contract, 'balance', [new Address(account).toScVal()]).catch(() => 0n);
        balances[code] = fromStroops(BigInt(raw as bigint));
      }),
    ),
    // From v4: the router and pools the owner lets agents swap through, or null.
    version >= SWAP_VERSION ? (simulateRead(net, account, 'swaps').catch(() => null) as Promise<{ router: string; pools: string[] } | null>) : null,
  ]);
  return {
    network: net.name,
    address: account,
    version,
    balances,
    ...(version >= SWAP_VERSION ? { agentSwaps: swaps ? { router: swaps.router, pools: swaps.pools } : null } : {}),
    explorer: `${net.explorerUrl}/contract/${account}`,
  };
}

// ---------------------------------------------------------------------------
// Agent grants: terms in, policy ScVal out; status ScVal in, JSON out.
// ---------------------------------------------------------------------------

/** An agent key as 32 bytes, from hex or a G... Stellar public key. */
export function agentKeyBytes(value: unknown, field = 'agent'): Buffer {
  const text = typeof value === 'string' ? value.trim() : '';
  if (StrKey.isValidEd25519PublicKey(text)) return Buffer.from(StrKey.decodeEd25519PublicKey(text));
  try {
    return hexBytes(text, 32, field);
  } catch {
    throw new PappusError('INVALID_KEY', `${field} must be an Ed25519 public key: 64 hex characters or a G... address`);
  }
}

export interface TokenTerms {
  code: string;
  contract: string;
  /** Most per period, stroops. */
  perPeriod: bigint;
  /** Most per payment, stroops; 0n = no per-payment cap. */
  perTx: bigint;
}

/** What an agent may spend, before an expiry is attached. */
export interface AgentTerms {
  limits: TokenTerms[];
  periodSec: number;
  /** Payees the agent may pay; empty = anyone. */
  recipients: string[];
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Validate the spending part of a grant: `limits` as { USDC: "50" } or
 * { USDC: { perPeriod: "50", perTx: "10" } }, `periodHours` (default 24) and
 * `recipients` (G... or C..., at most 8; omitted or empty = anyone).
 */
export function parseAgentTerms(net: NetworkConfig, input: Record<string, unknown>): AgentTerms {
  if (input.limits !== undefined && !isPlainObject(input.limits)) {
    throw new PappusError('INVALID_AGENT', 'limits must be an object, e.g. { "USDC": { "perPeriod": "50", "perTx": "10" } }');
  }
  const limits = Object.entries(input.limits ?? {}).map(([code, value]): TokenTerms => {
    const spec = isPlainObject(value) ? value : { perPeriod: value };
    const perPeriod = toStroops(String(spec.perPeriod ?? ''), `limits.${code}.perPeriod`);
    const hasCap = spec.perTx !== undefined && spec.perTx !== null && String(spec.perTx).trim() !== '';
    const perTx = hasCap ? toStroops(String(spec.perTx), `limits.${code}.perTx`) : 0n;
    if (perTx > perPeriod) throw new PappusError('INVALID_AGENT', `limits.${code}.perTx can't be more than limits.${code}.perPeriod`);
    return { code, contract: tokenContract(net, code), perPeriod, perTx };
  });
  if (limits.length === 0) throw new PappusError('INVALID_AGENT', 'limits needs at least one token, e.g. { "USDC": { "perPeriod": "50" } }');
  if (limits.length > MAX_AGENT_TOKENS) throw new PappusError('INVALID_AGENT', `an agent can hold at most ${MAX_AGENT_TOKENS} tokens`);
  if (new Set(limits.map((l) => l.contract)).size !== limits.length) throw new PappusError('INVALID_AGENT', 'each token may appear once in limits');
  limits.sort((a, b) => Buffer.compare(new Address(a.contract).toScAddress().toXDR(), new Address(b.contract).toScAddress().toXDR()));

  const hours = input.periodHours === undefined || input.periodHours === null ? DEFAULT_PERIOD_HOURS : Number(input.periodHours);
  if (!Number.isFinite(hours) || hours < 1 || hours > MAX_PERIOD_HOURS) {
    throw new PappusError('INVALID_AGENT', `periodHours must be between 1 and ${MAX_PERIOD_HOURS} (366 days)`);
  }

  if (input.recipients !== undefined && input.recipients !== null && !Array.isArray(input.recipients)) {
    throw new PappusError('INVALID_AGENT', 'recipients must be a list of G... or C... addresses');
  }
  const recipients = [...new Set(((input.recipients ?? []) as unknown[]).map((r) => String(r ?? '').trim()))];
  for (const r of recipients) {
    if (!StrKey.isValidEd25519PublicKey(r) && !StrKey.isValidContract(r)) {
      throw new PappusError('INVALID_ACCOUNT', `recipient ${r.slice(0, 60) || '(empty)'} must be a G... or C... address`);
    }
  }
  if (recipients.length > MAX_RECIPIENTS) throw new PappusError('INVALID_AGENT', `an agent can have at most ${MAX_RECIPIENTS} recipients`);
  return { limits, periodSec: Math.round(hours * 3600), recipients };
}

/** Unix seconds from `expiresAt` (unix seconds) or `expiresInDays`. */
export function parseExpiry(input: Record<string, unknown>, nowSec = Math.floor(Date.now() / 1000)): number {
  if (input.expiresAt !== undefined && input.expiresAt !== null) {
    const at = Number(input.expiresAt);
    if (!Number.isInteger(at) || at <= nowSec) throw new PappusError('INVALID_AGENT', 'expiresAt must be a future unix time in seconds');
    return at;
  }
  const days = Number(input.expiresInDays);
  if (input.expiresInDays === undefined || input.expiresInDays === null || !Number.isFinite(days) || days <= 0 || days > 3650) {
    throw new PappusError('INVALID_AGENT', 'give expiresAt (unix seconds) or expiresInDays (more than 0, at most 3650)');
  }
  return nowSec + Math.round(days * 86_400);
}

/** The contract's AgentPolicy as an ScVal (map keys in sorted order). */
export function agentPolicyScVal(terms: AgentTerms, expiresAt: number): xdr.ScVal {
  const entry = (key: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val });
  return xdr.ScVal.scvMap([
    entry('expires_at', nativeToScVal(expiresAt, { type: 'u64' })),
    entry(
      'limits',
      xdr.ScVal.scvMap(
        terms.limits.map(
          (l) =>
            new xdr.ScMapEntry({
              key: new Address(l.contract).toScVal(),
              val: xdr.ScVal.scvMap([
                entry('limit', nativeToScVal(l.perPeriod, { type: 'i128' })),
                entry('max_per_tx', nativeToScVal(l.perTx, { type: 'i128' })),
              ]),
            }),
        ),
      ),
    ),
    entry('period', nativeToScVal(terms.periodSec, { type: 'u64' })),
    entry('recipients', xdr.ScVal.scvVec(terms.recipients.map((r) => new Address(r).toScVal()))),
  ]);
}

/** An agent's grant as the contract holds it, plus its current window. Times are unix seconds, amounts stroops. */
export interface AgentOnChain {
  limits: Array<TokenTerms & { spent: bigint }>;
  periodSec: number;
  recipients: string[];
  expiresAt: number;
  /** When the grant was made; windows are anchored here. */
  start: number;
  /** Epoch the grant was made in, and the account's epoch now. */
  grantEpoch: number;
  epoch: number;
  /** Ledger time of the read. */
  now: number;
  windowStart: number;
  windowEnd: number;
}

const entriesOf = (value: unknown): Array<[string, unknown]> =>
  value instanceof Map ? [...value.entries()] : Object.entries((value ?? {}) as Record<string, unknown>);

/** Decode the native form (scValToNative) of the contract's AgentStatus. */
export function decodeAgentStatus(net: NetworkConfig, raw: unknown): AgentOnChain {
  const s = raw as {
    grant: { policy: { limits: unknown; period: bigint; recipients: string[]; expires_at: bigint }; start: bigint; epoch: number };
    epoch: number;
    now: bigint;
    window_start: bigint;
    window_end: bigint;
    spent: unknown;
  };
  const codes = tokenCodes(net);
  const spent = new Map(entriesOf(s.spent).map(([k, v]) => [k, BigInt(v as bigint)]));
  return {
    limits: entriesOf(s.grant.policy.limits).map(([contract, v]) => {
      const l = v as { limit: bigint; max_per_tx: bigint };
      return { code: codes.get(contract) ?? contract, contract, perPeriod: BigInt(l.limit), perTx: BigInt(l.max_per_tx), spent: spent.get(contract) ?? 0n };
    }),
    periodSec: Number(s.grant.policy.period),
    recipients: [...(s.grant.policy.recipients ?? [])].map(String),
    expiresAt: Number(s.grant.policy.expires_at),
    start: Number(s.grant.start),
    grantEpoch: Number(s.grant.epoch),
    epoch: Number(s.epoch),
    now: Number(s.now),
    windowStart: Number(s.window_start),
    windowEnd: Number(s.window_end),
  };
}

export type AgentState = 'active' | 'expired' | 'revoked';

export function agentState(a: Pick<AgentOnChain, 'grantEpoch' | 'epoch' | 'now' | 'expiresAt'>): AgentState {
  if (a.grantEpoch !== a.epoch) return 'revoked';
  return a.now >= a.expiresAt ? 'expired' : 'active';
}

const iso = (sec: number) => new Date(sec * 1000).toISOString();

/** The public JSON for an agent: amounts as decimal strings, times as ISO 8601. */
export function agentJson(key: Buffer, a: AgentOnChain) {
  const state = agentState(a);
  return {
    agent: key.toString('hex'),
    agentAddress: StrKey.encodeEd25519PublicKey(key),
    status: state,
    active: state === 'active',
    start: iso(a.start),
    expiresAt: iso(a.expiresAt),
    periodSeconds: a.periodSec,
    periodHours: a.periodSec / 3600,
    /** The current spending window; `end` is when the spent amounts reset. */
    window: { start: iso(a.windowStart), end: iso(a.windowEnd) },
    /** Empty means the agent may pay anyone. */
    recipients: a.recipients,
    epoch: { granted: a.grantEpoch, current: a.epoch, valid: a.grantEpoch === a.epoch },
    limits: a.limits.map((l) => {
      const left = l.perPeriod > l.spent ? l.perPeriod - l.spent : 0n;
      return {
        token: l.code,
        contract: l.contract,
        perPeriod: fromStroops(l.perPeriod),
        perTx: l.perTx > 0n ? fromStroops(l.perTx) : null,
        spent: fromStroops(l.spent),
        /** What the agent can still move in this window: 0 unless the agent is active. */
        remaining: fromStroops(state === 'active' ? left : 0n),
        /** @deprecated v1 names, kept for older clients: same as perPeriod and spent. */
        perDay: fromStroops(l.perPeriod),
        spentToday: fromStroops(l.spent),
      };
    }),
  };
}

/** Read an agent's grant and current window, or null if the account has no such agent. */
export async function readAgentStatus(net: NetworkConfig, account: string, key: Buffer): Promise<AgentOnChain | null> {
  let raw: unknown;
  try {
    raw = await simulateRead(net, account, 'agent_status', [xdr.ScVal.scvBytes(key)]);
  } catch (error) {
    if (error instanceof SimulationError) await requireCurrent(net, account);
    throw error;
  }
  return raw ? decodeAgentStatus(net, raw) : null;
}

export async function getAgent(netName: unknown, account: string, agentKey: string) {
  const net = testnet(netName);
  requireContract(account);
  const key = agentKeyBytes(agentKey);
  const status = await readAgentStatus(net, account, key);
  if (!status) throw new PappusError('NOT_FOUND', 'no such agent on this account', 404);
  return agentJson(key, status);
}

// ---------------------------------------------------------------------------
// Calls: build -> sign on device -> submit
// ---------------------------------------------------------------------------

export interface Invocation {
  contract: string;
  fn: string;
  args: xdr.ScVal[];
}

/** Actions that only a v2 account understands. */
const V2_ACTIONS = new Set(['add_agent', 'revoke_all']);
/** Actions that only a v4 account understands. */
const V4_ACTIONS = new Set(['set_swaps', 'swap']);

function swapRouterOf(net: NetworkConfig): string {
  if (!net.swapRouter) throw new PappusError('SWAP_UNAVAILABLE', 'no FX Router is deployed here yet', 503);
  return net.swapRouter;
}

/** set_swaps' route: the given router and pools, or the ones Pappus runs. Pools must be among Pappus's. */
function routeOf(net: NetworkConfig, action: Record<string, unknown>): { router: string; pools: string[] } {
  const router = action.router === undefined ? swapRouterOf(net) : String(action.router);
  if (router !== net.swapRouter) throw new PappusError('INVALID_SWAPS', `router must be the FX Router, ${net.swapRouter}`);
  const known = Object.values(net.swapPools);
  const pools = action.pools === undefined ? known : Array.isArray(action.pools) ? action.pools.map(String) : null;
  if (!pools || !pools.length || pools.length > 8 || pools.some((p) => !known.includes(p))) {
    throw new PappusError('INVALID_SWAPS', `pools must be 1 to 8 of the FX Pools: ${known.join(', ')}`);
  }
  return { router, pools: [...new Set(pools)] };
}

/** What a rotate_owner proof signs: the account's address as ScVal XDR. */
export const rotationMessage = (account: string): Uint8Array => new Uint8Array(new Address(account).toScVal().toXDR());

/**
 * Check that `proof` is the new key's ML-DSA-44 signature over the account's
 * address, so a rotation can't hand the account to a key nobody can sign with.
 * Accounts before v3 don't check this on-chain; the API checks it for them too.
 */
export function verifyRotationProof(account: string, newOwner: Buffer, proof: Buffer): void {
  let ok = false;
  try {
    ok = ml_dsa44.verify(proof, rotationMessage(account), newOwner, { context: ROTATE_CONTEXT });
  } catch {
    ok = false;
  }
  if (!ok) {
    throw new PappusError(
      'INVALID_PROOF',
      "proof must be the new owner key's ML-DSA-44 signature over this account's address (ScVal XDR) with the context pappus:rotate_owner",
    );
  }
}

/**
 * The contract call an action asks for. `accountVersion` picks the call's shape
 * where versions differ (rotate_owner takes the proof from v3 on).
 */
export function actionToInvocation(net: NetworkConfig, account: string, action: Record<string, unknown>, accountVersion = LATEST_ACCOUNT_VERSION): Invocation {
  switch (action.type) {
    case 'transfer': {
      const to = String(action.to ?? '');
      if (!StrKey.isValidEd25519PublicKey(to) && !StrKey.isValidContract(to)) {
        throw new PappusError('INVALID_ACCOUNT', 'to must be a G... or C... address');
      }
      const amount = toStroops(String(action.amount ?? ''));
      return {
        contract: tokenContract(net, String(action.token ?? '')),
        fn: 'transfer',
        args: [new Address(account).toScVal(), new Address(to).toScVal(), nativeToScVal(amount, { type: 'i128' })],
      };
    }
    case 'add_agent': {
      const agent = agentKeyBytes(action.agent);
      const terms = parseAgentTerms(net, action);
      const expiresAt = parseExpiry(action);
      return { contract: account, fn: 'add_agent', args: [xdr.ScVal.scvBytes(agent), agentPolicyScVal(terms, expiresAt)] };
    }
    case 'remove_agent':
      // Signed by the owner (any agent) or by the agent itself (only its own key).
      return { contract: account, fn: 'remove_agent', args: [xdr.ScVal.scvBytes(agentKeyBytes(action.agent))] };
    case 'revoke_all':
      return { contract: account, fn: 'revoke_all', args: [] };
    case 'set_swaps': {
      // Owner only: let agents swap through this router and these pools (by default, the ones Pappus runs).
      const route = action.disable === true ? { router: swapRouterOf(net), pools: [] as string[] } : routeOf(net, action);
      return {
        contract: account,
        fn: 'set_swaps',
        args: [new Address(route.router).toScVal(), xdr.ScVal.scvVec(route.pools.map((p) => new Address(p).toScVal()))],
      };
    }
    case 'rotate_owner': {
      const newOwner = hexBytes(action.newOwner, OWNER_KEY_BYTES, 'newOwner');
      const proofHex = typeof action.proof === 'string' ? action.proof.replace(/^0x/, '') : '';
      if (!/^[0-9a-fA-F]*$/.test(proofHex) || proofHex.length !== OWNER_SIG_BYTES * 2) {
        throw new PappusError('INVALID_PROOF', `proof is required: the new owner key's ML-DSA-44 signature, ${OWNER_SIG_BYTES} bytes of hex`);
      }
      const proof = Buffer.from(proofHex, 'hex');
      verifyRotationProof(account, newOwner, proof);
      const args = [xdr.ScVal.scvBytes(newOwner)];
      if (accountVersion >= ROTATION_PROOF_VERSION) args.push(xdr.ScVal.scvBytes(proof));
      return { contract: account, fn: 'rotate_owner', args };
    }
    default:
      throw new PappusError('INVALID_ACTION', 'type must be transfer, swap, add_agent, remove_agent, revoke_all, rotate_owner or set_swaps');
  }
}

type AuthEntry = xdr.SorobanAuthorizationEntry;

/** Address credentials of an entry, or null for source-account or delegated credentials. */
function addressCredentials(entry: AuthEntry) {
  const creds = entry.credentials;
  if (creds.type === 'sorobanCredentialsAddress') return creds.address;
  if (creds.type === 'sorobanCredentialsAddressV2') return creds.addressV2;
  return null;
}

const text = (value: { bytes: Uint8Array }) => Buffer.from(value.bytes).toString('utf8');

const isBytes = (v: xdr.ScVal, length: number) => v.type === 'scvBytes' && v.bytes.value.length === length;

/** Calls on the account itself the relayer will carry, with the argument check for each. */
const OWN_CALLS: Record<string, (args: xdr.ScVal[]) => boolean> = {
  add_agent: (args) => args.length === 2 && isBytes(args[0], 32) && args[1].type === 'scvMap',
  // The owner may remove any agent; the contract lets an agent remove only itself.
  remove_agent: (args) => args.length === 1 && isBytes(args[0], 32),
  revoke_all: (args) => args.length === 0,
  set_swaps: (args) => args.length === 2 && args[0].type === 'scvAddress' && args[1].type === 'scvVec' && (args[1].vec ?? []).every((v) => v.type === 'scvAddress'),
  // v3 accounts take the new key's proof as a second argument.
  rotate_owner: (args) =>
    (args.length === 1 || (args.length === 2 && isBytes(args[1], OWNER_SIG_BYTES))) && isBytes(args[0], OWNER_KEY_BYTES),
};

/**
 * Reject any authorization that isn't one of the allowed actions for this
 * account. The relayer only ever submits entries that pass this check.
 */
export function checkAllowed(net: NetworkConfig, account: string, entry: AuthEntry): void {
  const creds = addressCredentials(entry);
  if (!creds) throw new PappusError('NOT_ALLOWED', 'only the account itself may authorize');
  if (Address.fromScAddress(creds.address).toString() !== account) {
    throw new PappusError('NOT_ALLOWED', 'authorization is for a different account');
  }
  const root = entry.rootInvocation;
  if (root.subInvocations.length > 0) {
    // The one nested shape allowed: a swap through the FX Router and the router's pull of what it sells.
    checkRouterSwap(net, account, root);
    return;
  }
  const fn = root.function;
  if (fn.type !== 'sorobanAuthorizedFunctionTypeContractFn') throw new PappusError('NOT_ALLOWED', 'only contract calls are allowed');
  const call = fn.contractFn;
  const contract = Address.fromScAddress(call.contractAddress).toString();
  const name = text(call.functionName);
  const ownCheck = contract === account && Object.hasOwn(OWN_CALLS, name) ? OWN_CALLS[name] : null;
  if (ownCheck) {
    if (!ownCheck(call.args)) throw new PappusError('NOT_ALLOWED', `${name} has the wrong arguments`);
    return;
  }
  const transfer =
    tokenCodes(net).has(contract) &&
    name === 'transfer' &&
    call.args.length === 3 &&
    call.args[0].type === 'scvAddress' &&
    Address.fromScVal(call.args[0]).toString() === account;
  if (!transfer) throw new PappusError('NOT_ALLOWED', `${name} on ${contract} is not an allowed action`);
}

const addressOf = (v: xdr.ScVal | undefined) => (v?.type === 'scvAddress' ? Address.fromScVal(v).toString() : null);

/** Every coin an account may hold and sell here: the corridor coins, the pool-only coins and XLM. */
function sellableTokens(net: NetworkConfig): Set<string> {
  const tokens = new Set(tokenCodes(net).keys());
  for (const coin of Object.values(net.swapCoins)) tokens.add(new Asset(coin.code, coin.issuer).contractId(net.passphrase));
  return tokens;
}

/**
 * `router.swap(account, sell, pools, amount_in, min_out, to)` on the configured FX Router,
 * through its pools only, with exactly one nested authorization: `sell.transfer(account,
 * router, amount_in)`, the router taking what the account sells. Anything else nested is refused.
 */
function checkRouterSwap(net: NetworkConfig, account: string, root: xdr.SorobanAuthorizedInvocation): void {
  const refuse = (why: string): never => {
    throw new PappusError('NOT_ALLOWED', `nested calls are allowed only for a swap through the FX Router: ${why}`);
  };
  const fn = root.function;
  if (fn.type !== 'sorobanAuthorizedFunctionTypeContractFn') return refuse('not a contract call');
  const call = fn.contractFn;
  const router = Address.fromScAddress(call.contractAddress).toString();
  if (!net.swapRouter || router !== net.swapRouter || text(call.functionName) !== 'swap') return refuse('not the router’s swap');
  const [trader, sell, pools, amountIn, minOut, to] = call.args;
  if (call.args.length !== 6 || addressOf(trader) !== account) return refuse('the swap must sell this account’s own funds');
  const sellToken = addressOf(sell);
  if (!sellToken || !sellableTokens(net).has(sellToken)) return refuse('it sells a coin Pappus doesn’t trade');
  const known = new Set(Object.values(net.swapPools));
  const route = pools?.type === 'scvVec' ? (pools.vec ?? []).map(addressOf) : [];
  if (!route.length || route.some((p) => !p || !known.has(p))) return refuse('it names a pool that isn’t one of the FX Pools');
  if (amountIn?.type !== 'scvI128' || minOut?.type !== 'scvI128' || !addressOf(to)) return refuse('malformed amounts or recipient');
  if (root.subInvocations.length !== 1) return refuse('expected exactly the router’s pull of the coin sold');
  const pull = root.subInvocations[0];
  const pullFn = pull.function;
  if (pull.subInvocations.length > 0 || pullFn.type !== 'sorobanAuthorizedFunctionTypeContractFn') return refuse('the pull may not nest further');
  const p = pullFn.contractFn;
  const ok =
    Address.fromScAddress(p.contractAddress).toString() === sellToken &&
    text(p.functionName) === 'transfer' &&
    p.args.length === 3 &&
    addressOf(p.args[0]) === account &&
    addressOf(p.args[1]) === router &&
    p.args[2].toXDR('base64') === amountIn.toXDR('base64');
  if (!ok) refuse('the nested call must be the router taking exactly the amount sold');
}

/** Sign `entry` for the account with a signature value produced elsewhere; returns the payload that was signed. */
async function attachSignature(net: NetworkConfig, entry: AuthEntry, validUntil: number, signature: xdr.ScVal) {
  let payload: Uint8Array = new Uint8Array();
  const signed = await authorizeEntry(
    entry,
    async (_preimage, p) => {
      payload = p;
      return { signatureScVal: signature };
    },
    validUntil,
    net.passphrase,
  );
  return { signed, payload: Buffer.from(payload) };
}

function invokeTx(net: NetworkConfig, source: { accountId(): string; sequenceNumber(): string; incrementSequenceNumber(): void }, inv: Invocation, auth: xdr.SorobanAuthorizationEntry[]) {
  return new TransactionBuilder(source, { fee: '2000000', networkPassphrase: net.passphrase })
    .addOperation(Operation.invokeContractFunction({ contract: inv.contract, function: inv.fn, args: inv.args, auth }))
    .setTimeout(120)
    .build();
}

// Stellar Asset Contract error codes that a transfer can hit.
const TOKEN_ERRORS: Record<number, [string, string]> = {
  6: ['DESTINATION_NOT_FOUND', 'the recipient account does not exist'],
  10: ['INSUFFICIENT_BALANCE', 'the account does not hold enough of that token'],
  11: ['DEAUTHORIZED', 'the issuer has frozen this balance'],
  13: ['DESTINATION_NO_TRUSTLINE', 'the recipient has no trustline for that token'],
};

/** Contract errors in a failed simulation's diagnostic events, innermost first. */
function contractErrors(sim: rpc.Api.SimulateTransactionErrorResponse): Array<{ contract: string; code: number }> {
  const found: Array<{ contract: string; code: number }> = [];
  for (const diagnostic of sim.events ?? []) {
    const event = (diagnostic as unknown as { event?: { toXdrObject(): unknown } }).event?.toXdrObject() as
      | { contractId: Uint8Array | null; body: { v0: { topics: Array<{ sym?: unknown; error?: { type: number; contractCode?: number } }> } } }
      | undefined;
    const topics = event?.body?.v0?.topics ?? [];
    const err = topics[1]?.error;
    if (event?.contractId && String(topics[0]?.sym) === 'error' && err?.type === 0 && err.contractCode !== undefined) {
      found.push({ contract: StrKey.encodeContract(Buffer.from(event.contractId)), code: err.contractCode });
    }
  }
  return found;
}

/** The FX Pool and Router error mapping, loaded with the swap module (which imports this one). */
let swapError: ((code: number) => PappusError | null) | null = null;
async function loadSwapErrors() {
  swapError ??= (await import('./swap.ts')).swapContractError;
}

/** Turn a failed simulation into the reason the contracts gave. */
function explainFailure(net: NetworkConfig, account: string, sim: rpc.Api.SimulateTransactionErrorResponse): never {
  const errors = contractErrors(sim);
  const fromAccount = errors.find((e) => e.contract === account && ACCOUNT_ERRORS[e.code]);
  if (fromAccount) {
    const [code, message] = ACCOUNT_ERRORS[fromAccount.code];
    throw new PappusError(code, message, 422, { contract: account, contractError: fromAccount.code });
  }
  const tokens = sellableTokens(net);
  const fromToken = errors.find((e) => tokens.has(e.contract) && TOKEN_ERRORS[e.code]);
  if (fromToken) {
    const [code, message] = TOKEN_ERRORS[fromToken.code];
    throw new PappusError(code, message, 422, { contract: fromToken.contract, contractError: fromToken.code });
  }
  const swapContracts = new Set([...Object.values(net.swapPools), ...(net.swapRouter ? [net.swapRouter] : [])]);
  const fromSwap = errors.find((e) => swapContracts.has(e.contract));
  if (fromSwap && swapError) {
    const mapped = swapError(fromSwap.code);
    if (mapped) throw mapped;
  }
  if (/Error\((Auth|Crypto)/.test(sim.error)) {
    throw new PappusError('INVALID_SIGNATURE', 'the signature does not verify for this account', 422);
  }
  throw new PappusError('SIMULATION_FAILED', sim.error.slice(0, 400), 422);
}

/** Step 2: what to sign. */
export async function prepareCall(account: string, input: { network?: unknown; action?: unknown }) {
  const net = testnet(input.network);
  requireContract(account);
  if (typeof input.action !== 'object' || input.action === null) throw new PappusError('INVALID_ACTION', 'action is required');
  const action = input.action as Record<string, unknown>;
  // rotate_owner's arguments depend on the account's version.
  const version = action.type === 'rotate_owner' ? await accountVersion(net, account) : LATEST_ACCOUNT_VERSION;
  if (version === null) throw new PappusError('NOT_FOUND', `no Pappus account at ${account}`, 404);
  let quote: Record<string, unknown> | undefined;
  let inv: Invocation;
  if (action.type === 'swap') {
    // Priced now from the pools; the router call carries the minimum the account accepts.
    const { accountSwapCall } = await import('./swap.ts');
    const built = await accountSwapCall(account, action);
    inv = { contract: built.contract, fn: built.fn, args: built.args };
    quote = built.quote;
  } else {
    inv = actionToInvocation(net, account, action, version);
  }
  const payer = relayer(net);
  if (V2_ACTIONS.has(String(action.type))) await requireCurrent(net, account);
  if (V4_ACTIONS.has(String(action.type))) await requireSwaps(net, account);
  const server = rpcServer(net);
  await loadSwapErrors();

  const sim = await server.simulateTransaction(invokeTx(net, await server.getAccount(payer.publicKey()), inv, []));
  if (rpc.Api.isSimulationError(sim)) explainFailure(net, account, sim);
  const entries = sim.result?.auth ?? [];
  if (entries.length !== 1) throw new PappusError('NOT_ALLOWED', `expected one authorization, got ${entries.length}`);
  const entry = entries[0];
  checkAllowed(net, account, entry);
  const validUntilLedger = sim.latestLedger + AUTH_VALIDITY_LEDGERS;
  const { payload } = await attachSignature(net, entry, validUntilLedger, xdr.ScVal.scvVoid());

  return {
    network: net.name,
    account,
    action: input.action,
    ...(quote ? { quote } : {}),
    payload: payload.toString('hex'),
    authEntry: entry.toXDR('base64'),
    validUntilLedger,
    sign: 'owner: ML-DSA-44 over the 32 payload bytes, empty context; agent: Ed25519 over the 32 payload bytes (agents may sign transfers, swaps through the router the owner set, and remove_agent of their own key)',
  };
}

function signatureScVal(input: Record<string, unknown>): xdr.ScVal {
  if (input.type === 'owner') {
    return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Owner'), xdr.ScVal.scvBytes(hexBytes(input.signature, OWNER_SIG_BYTES, 'signature'))]);
  }
  if (input.type === 'agent') {
    return xdr.ScVal.scvVec([
      xdr.ScVal.scvSymbol('Agent'),
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('public_key'), val: xdr.ScVal.scvBytes(hexBytes(input.publicKey, 32, 'publicKey')) }),
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('signature'), val: xdr.ScVal.scvBytes(hexBytes(input.signature, 64, 'signature')) }),
      ]),
    ]);
  }
  throw new PappusError('INVALID_SIGNATURE', 'signature.type must be "owner" or "agent"');
}

/** Step 4: attach the device's signature, rebuild the transaction here, pay the fee, submit. */
export async function submitCall(
  account: string,
  input: { network?: unknown; authEntry?: unknown; validUntilLedger?: unknown; signature?: unknown },
) {
  const net = testnet(input.network);
  requireContract(account);
  let entry: xdr.SorobanAuthorizationEntry;
  try {
    entry = xdr.SorobanAuthorizationEntry.fromXDR(String(input.authEntry ?? ''), 'base64');
  } catch {
    throw new PappusError('INVALID_AUTH', 'authEntry must be the base64 value from the prepare step');
  }
  checkAllowed(net, account, entry);
  await requirePappusAccount(net, account);
  const validUntil = Number(input.validUntilLedger);
  if (!Number.isInteger(validUntil) || validUntil <= 0) throw new PappusError('INVALID_AUTH', 'validUntilLedger from the prepare step is required');
  if (typeof input.signature !== 'object' || input.signature === null) throw new PappusError('INVALID_SIGNATURE', 'signature is required');
  const { signed } = await attachSignature(net, entry, validUntil, signatureScVal(input.signature as Record<string, unknown>));

  const fn = entry.rootInvocation.function;
  if (fn.type !== 'sorobanAuthorizedFunctionTypeContractFn') throw new PappusError('NOT_ALLOWED', 'only contract calls are allowed');
  const inv: Invocation = {
    contract: Address.fromScAddress(fn.contractFn.contractAddress).toString(),
    fn: text(fn.contractFn.functionName),
    args: fn.contractFn.args,
  };
  const payer = relayer(net);
  const server = rpcServer(net);
  const tx = invokeTx(net, await server.getAccount(payer.publicKey()), inv, [signed]);
  await loadSwapErrors();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) explainFailure(net, account, sim);
  const result = await signAndSubmit(net, rpc.assembleTransaction(tx, sim).build(), payer);
  return { network: net.name, account, function: inv.fn, hash: result.hash, ledger: result.ledger, explorer: `${net.explorerUrl}/tx/${result.hash}` };
}

// ---------------------------------------------------------------------------
// Testnet faucet: test USDC for a new account, bought on the testnet DEX.
// ---------------------------------------------------------------------------

const lastDrip = new Map<string, number>();
const DRIP = '25';
const DRIP_XLM = '5';

export async function faucet(input: { network?: unknown; account?: unknown }) {
  const net = testnet(input.network);
  const account = requireContract(String(input.account ?? ''));
  const last = lastDrip.get(account) ?? 0;
  const waitMs = last + 60 * 60 * 1000 - Date.now();
  if (waitMs > 0) {
    const retryAfterSec = Math.ceil(waitMs / 1000);
    throw new PappusError('RATE_LIMITED', `one faucet drip per account per hour; try again in ${Math.ceil(retryAfterSec / 60)} min`, 429, { retryAfterSec });
  }
  await requirePappusAccount(net, account);

  const payer = relayer(net);
  const server = rpcServer(net);
  const usdc = net.stablecoins.USDC;
  const usdcContract = tokenContract(net, 'USDC');
  const held = BigInt((await simulateRead(net, usdcContract, 'balance', [new Address(payer.publicKey()).toScVal()]).catch(() => 0n)) as bigint);
  if (held < toStroops(DRIP)) {
    throw new PappusError('FAUCET_EMPTY', `the relayer holds ${fromStroops(held)} test USDC; run "npm run demo -- --fund-relayer"`, 503);
  }
  lastDrip.set(account, Date.now());
  const send = async (token: string, amount: string) => {
    const tx = (await server.prepareTransaction(
      invokeTx(
        net,
        await server.getAccount(payer.publicKey()),
        {
          contract: token,
          fn: 'transfer',
          args: [new Address(payer.publicKey()).toScVal(), new Address(account).toScVal(), nativeToScVal(toStroops(amount), { type: 'i128' })],
        },
        [],
      ),
    )) as Transaction;
    return (await signAndSubmit(net, tx, payer)).hash;
  };
  const hash = await send(usdcContract, DRIP);
  const xlmHash = await send(tokenContract(net, 'XLM'), DRIP_XLM);
  return {
    network: net.name,
    account,
    sent: [
      { asset: `${usdc.code}:${usdc.issuer}`, amount: DRIP, hash },
      { asset: 'XLM', amount: DRIP_XLM, hash: xlmHash },
    ],
    hash,
    explorer: `${net.explorerUrl}/tx/${hash}`,
  };
}
