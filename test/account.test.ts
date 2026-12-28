// Pappus Accounts without the network: the relayer's allowlist, agent policy
// encoding (v2), and how an agent's on-chain status reads back.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Address, Asset, Keypair, StrKey, nativeToScVal, scValToNative, xdr } from '@stellar/stellar-sdk';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import { network } from '../src/config.ts';
import { PappusError } from '../src/errors.ts';
import {
  ACCOUNT_ERRORS,
  actionToInvocation,
  agentJson,
  agentKeyBytes,
  agentPolicyScVal,
  checkAllowed,
  decodeAgentStatus,
  parseAgentTerms,
  parseExpiry,
  ROTATE_CONTEXT,
  rotationMessage,
  tokenContract,
  type AgentOnChain,
} from '../src/account.ts';

const net = network('testnet');
const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 1));
const OTHER_ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 2));
const USDC = tokenContract(net, 'USDC');
const XLM = tokenContract(net, 'XLM');
const AGENT = Buffer.alloc(32, 7);
const G = Keypair.random().publicKey();

const code = (expected: string) => (e: unknown) => e instanceof PappusError && e.code === expected;

function entry(contract: string, fn: string, args: xdr.ScVal[], options: { for?: string; sub?: boolean; source?: boolean } = {}) {
  const invocation = (c: string, f: string, a: xdr.ScVal[], subInvocations: xdr.SorobanAuthorizedInvocation[]) =>
    new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({ contractAddress: new Address(c).toScAddress(), functionName: f, args: a }),
      ),
      subInvocations,
    });
  const credentials = options.source
    ? xdr.SorobanCredentials.sorobanCredentialsSourceAccount()
    : xdr.SorobanCredentials.sorobanCredentialsAddress(
        new xdr.SorobanAddressCredentials({
          address: new Address(options.for ?? ACCOUNT).toScAddress(),
          nonce: xdr.Int64.fromString('1'),
          signatureExpirationLedger: 100,
          signature: xdr.ScVal.scvVoid(),
        }),
      );
  const sub = options.sub ? [invocation(USDC, 'transfer', [], [])] : [];
  // Round-trip through XDR, as the relayer receives it.
  return xdr.SorobanAuthorizationEntry.fromXDR(
    new xdr.SorobanAuthorizationEntry({ credentials, rootInvocation: invocation(contract, fn, args, sub) }).toXDR('base64'),
    'base64',
  );
}

const bytes = (n: number) => xdr.ScVal.scvBytes(Buffer.alloc(n, 9));
const addr = (a: string) => new Address(a).toScVal();
const i128 = (n: bigint) => nativeToScVal(n, { type: 'i128' });
const policyArg = () => agentPolicyScVal(parseAgentTerms(net, { limits: { USDC: '10' } }), 2_000_000_000);

// --- the relayer's allowlist ------------------------------------------------------

test('checkAllowed passes the account administration calls, revoke_all included', () => {
  for (const [fn, args] of [
    ['add_agent', [bytes(32), policyArg()]],
    ['remove_agent', [bytes(32)]],
    ['revoke_all', []],
    ['rotate_owner', [bytes(1312)]],
    ['rotate_owner', [bytes(1312), bytes(2420)]], // v3: with the new key's proof
  ] as Array<[string, xdr.ScVal[]]>) {
    assert.doesNotThrow(() => checkAllowed(net, ACCOUNT, entry(ACCOUNT, fn, args)), fn);
  }
});

test('checkAllowed passes an agent removing a key (the contract limits agents to their own)', () => {
  // The relayer can't tell who will sign, so it accepts any single 32-byte key here;
  // contracts/pq-account refuses an agent signature for any key but its own.
  assert.doesNotThrow(() => checkAllowed(net, ACCOUNT, entry(ACCOUNT, 'remove_agent', [xdr.ScVal.scvBytes(AGENT)])));
});

test('checkAllowed passes transfers of known tokens from the account only', () => {
  assert.doesNotThrow(() => checkAllowed(net, ACCOUNT, entry(USDC, 'transfer', [addr(ACCOUNT), addr(G), i128(1n)])));
  assert.doesNotThrow(() => checkAllowed(net, ACCOUNT, entry(XLM, 'transfer', [addr(ACCOUNT), addr(OTHER_ACCOUNT), i128(1n)])));
});

test('checkAllowed refuses administration calls with the wrong arguments', () => {
  const cases: Array<[string, xdr.ScVal[]]> = [
    ['revoke_all', [bytes(32)]],
    ['remove_agent', []],
    ['remove_agent', [bytes(32), bytes(32)]],
    ['remove_agent', [bytes(31)]],
    ['remove_agent', [addr(G)]],
    ['add_agent', [bytes(32)]],
    ['add_agent', [bytes(32), bytes(4)]],
    ['rotate_owner', [bytes(32)]],
    ['rotate_owner', [bytes(1312), bytes(64)]],
    ['rotate_owner', [bytes(1312), bytes(2420), bytes(2420)]],
    ['rotate_owner', [bytes(2420), bytes(1312)]],
  ];
  for (const [fn, args] of cases) {
    assert.throws(() => checkAllowed(net, ACCOUNT, entry(ACCOUNT, fn, args)), code('NOT_ALLOWED'), `${fn}(${args.length})`);
  }
});

test('checkAllowed refuses everything else', () => {
  const cases: Array<[string, ReturnType<typeof entry>]> = [
    ['revoke_all on another contract', entry(OTHER_ACCOUNT, 'revoke_all', [])],
    ['remove_agent on another contract', entry(OTHER_ACCOUNT, 'remove_agent', [bytes(32)])],
    ['an unknown function on the account', entry(ACCOUNT, 'upgrade', [bytes(32)])],
    ['a transfer from another account', entry(USDC, 'transfer', [addr(OTHER_ACCOUNT), addr(G), i128(1n)])],
    ['a transfer with a non-address from', entry(USDC, 'transfer', [bytes(32), addr(G), i128(1n)])],
    ['a transfer of an unknown token', entry(OTHER_ACCOUNT, 'transfer', [addr(ACCOUNT), addr(G), i128(1n)])],
    ['approve', entry(USDC, 'approve', [addr(ACCOUNT), addr(G), i128(1n), nativeToScVal(1, { type: 'u32' })])],
    ['transfer_from', entry(USDC, 'transfer_from', [addr(ACCOUNT), addr(ACCOUNT), addr(G), i128(1n)])],
    ['nested calls', entry(ACCOUNT, 'revoke_all', [], { sub: true })],
    ["another account's authorization", entry(OTHER_ACCOUNT, 'revoke_all', [], { for: OTHER_ACCOUNT })],
    ['source-account credentials', entry(ACCOUNT, 'revoke_all', [], { source: true })],
  ];
  for (const [label, e] of cases) {
    assert.throws(() => checkAllowed(net, ACCOUNT, e), code('NOT_ALLOWED'), label);
  }
});

// --- swaps through the FX Router (v4) ------------------------------------------------

const ROUTER = net.swapRouter!;
const [POOL] = Object.values(net.swapPools);

function invocation(c: string, f: string, a: xdr.ScVal[], subInvocations: xdr.SorobanAuthorizedInvocation[] = []) {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(c).toScAddress(), functionName: f, args: a }),
    ),
    subInvocations,
  });
}

/** The router's swap as the account authorizes it, with the router's pull of what it sells nested inside. */
function swapEntry(o: { router?: string; trader?: string; sell?: string; pools?: string[]; amount?: bigint; to?: string; pulls?: xdr.SorobanAuthorizedInvocation[] } = {}) {
  const router = o.router ?? ROUTER;
  const sell = o.sell ?? USDC;
  const amount = o.amount ?? 5_0000000n;
  const args = [
    addr(o.trader ?? ACCOUNT),
    addr(sell),
    xdr.ScVal.scvVec((o.pools ?? [POOL]).map(addr)),
    i128(amount),
    i128(1n),
    addr(o.to ?? ACCOUNT),
  ];
  const pulls = o.pulls ?? [invocation(sell, 'transfer', [addr(ACCOUNT), addr(router), i128(amount)])];
  const credentials = xdr.SorobanCredentials.sorobanCredentialsAddress(
    new xdr.SorobanAddressCredentials({ address: new Address(ACCOUNT).toScAddress(), nonce: xdr.Int64.fromString('1'), signatureExpirationLedger: 100, signature: xdr.ScVal.scvVoid() }),
  );
  return xdr.SorobanAuthorizationEntry.fromXDR(
    new xdr.SorobanAuthorizationEntry({ credentials, rootInvocation: invocation(router, 'swap', args, pulls) }).toXDR('base64'),
    'base64',
  );
}

test('checkAllowed passes a swap through the FX Router with only the router taking what is sold', () => {
  assert.doesNotThrow(() => checkAllowed(net, ACCOUNT, swapEntry()));
  assert.doesNotThrow(() => checkAllowed(net, ACCOUNT, swapEntry({ to: G })), 'paying someone else in their currency');
  assert.doesNotThrow(() => checkAllowed(net, ACCOUNT, swapEntry({ pools: Object.values(net.swapPools) })), 'two pools');
});

test('checkAllowed carries a route through the FX Reserve, which trades like a pool, and no other reserve', () => {
  const reserve = net.reserves.pMXN;
  assert.ok(reserve, 'the testnet reserve is recorded in deployments/testnet.json');
  assert.ok(Object.values(net.swapPools).includes(reserve), 'the reserve is listed with the pools');
  assert.doesNotThrow(() => checkAllowed(net, ACCOUNT, swapEntry({ pools: [reserve] })), 'dollars for reserve-issued pesos');
  assert.doesNotThrow(() => checkAllowed(net, ACCOUNT, swapEntry({ pools: [reserve], to: G })), 'reserve-issued pesos paid to a supplier');
  const coin = new Asset('pMXN', net.swapCoins.pMXN.issuer).contractId(net.passphrase);
  const pull = [invocation(coin, 'transfer', [addr(ACCOUNT), addr(ROUTER), i128(5_0000000n)])];
  assert.doesNotThrow(() => checkAllowed(net, ACCOUNT, swapEntry({ sell: coin, pools: [reserve, POOL], pulls: pull })), 'selling the coin back');
  // A reserve that isn't the configured one is an unknown pool.
  const elsewhere = Keypair.random().publicKey();
  assert.throws(() => checkAllowed(net, ACCOUNT, swapEntry({ pools: [reserve, OTHER_ACCOUNT] })), code('NOT_ALLOWED'));
  assert.throws(() => checkAllowed(net, ACCOUNT, swapEntry({ pools: [reserve], to: elsewhere, router: OTHER_ACCOUNT })), code('NOT_ALLOWED'));
});

test('checkAllowed refuses a swap the relayer should not carry', () => {
  const stranger = Keypair.random().publicKey();
  const cases: Array<[string, ReturnType<typeof entry>]> = [
    ['another contract’s swap', swapEntry({ router: OTHER_ACCOUNT })],
    ['another trader’s funds', swapEntry({ trader: OTHER_ACCOUNT })],
    ['a pool Pappus doesn’t run', swapEntry({ pools: [POOL, OTHER_ACCOUNT] })],
    ['no pools', swapEntry({ pools: [] })],
    ['an unknown coin', swapEntry({ sell: OTHER_ACCOUNT, pulls: [invocation(OTHER_ACCOUNT, 'transfer', [addr(ACCOUNT), addr(ROUTER), i128(5_0000000n)])] })],
    ['no pull', swapEntry({ pulls: [] })],
    ['a pull of more than is sold', swapEntry({ pulls: [invocation(USDC, 'transfer', [addr(ACCOUNT), addr(ROUTER), i128(6_0000000n)])] })],
    ['a pull to someone else', swapEntry({ pulls: [invocation(USDC, 'transfer', [addr(ACCOUNT), addr(stranger), i128(5_0000000n)])] })],
    ['a pull of another coin', swapEntry({ pulls: [invocation(XLM, 'transfer', [addr(ACCOUNT), addr(ROUTER), i128(5_0000000n)])] })],
    ['an approve instead of a pull', swapEntry({ pulls: [invocation(USDC, 'approve', [addr(ACCOUNT), addr(ROUTER), i128(5_0000000n), nativeToScVal(1, { type: 'u32' })])] })],
    ['a second nested call', swapEntry({ pulls: [invocation(USDC, 'transfer', [addr(ACCOUNT), addr(ROUTER), i128(5_0000000n)]), invocation(USDC, 'transfer', [addr(ACCOUNT), addr(stranger), i128(1n)])] })],
    ['a pull that nests again', swapEntry({ pulls: [invocation(USDC, 'transfer', [addr(ACCOUNT), addr(ROUTER), i128(5_0000000n)], [invocation(USDC, 'transfer', [addr(ACCOUNT), addr(stranger), i128(1n)])])] })],
  ];
  for (const [label, e] of cases) {
    assert.throws(() => checkAllowed(net, ACCOUNT, e), code('NOT_ALLOWED'), label);
  }
});

test('set_swaps names the FX Router and its pools, and the relayer carries it', () => {
  const inv = actionToInvocation(net, ACCOUNT, { type: 'set_swaps' });
  assert.equal(inv.contract, ACCOUNT);
  assert.equal(inv.fn, 'set_swaps');
  assert.deepEqual(scValToNative(inv.args[0]), ROUTER);
  assert.deepEqual(scValToNative(inv.args[1]), Object.values(net.swapPools));
  assert.doesNotThrow(() => checkAllowed(net, ACCOUNT, entry(ACCOUNT, 'set_swaps', inv.args)));
  const off = actionToInvocation(net, ACCOUNT, { type: 'set_swaps', disable: true });
  assert.deepEqual(scValToNative(off.args[1]), []);
  assert.throws(() => actionToInvocation(net, ACCOUNT, { type: 'set_swaps', pools: [OTHER_ACCOUNT] }), code('INVALID_SWAPS'));
  assert.throws(() => actionToInvocation(net, ACCOUNT, { type: 'set_swaps', router: OTHER_ACCOUNT }), code('INVALID_SWAPS'));
  assert.throws(() => checkAllowed(net, ACCOUNT, entry(ACCOUNT, 'set_swaps', [addr(ROUTER), bytes(32)])), code('NOT_ALLOWED'));
});

// --- actions ----------------------------------------------------------------------

test('revoke_all and remove_agent build calls on the account itself', () => {
  assert.deepEqual(actionToInvocation(net, ACCOUNT, { type: 'revoke_all' }), { contract: ACCOUNT, fn: 'revoke_all', args: [] });
  const byG = actionToInvocation(net, ACCOUNT, { type: 'remove_agent', agent: StrKey.encodeEd25519PublicKey(AGENT) });
  const byHex = actionToInvocation(net, ACCOUNT, { type: 'remove_agent', agent: AGENT.toString('hex') });
  assert.equal(byG.args[0].toXDR('base64'), byHex.args[0].toXDR('base64'));
  assert.throws(() => actionToInvocation(net, ACCOUNT, { type: 'upgrade' }), code('INVALID_ACTION'));
  assert.throws(() => agentKeyBytes('abc'), code('INVALID_KEY'));
});

test('add_agent accepts the v1 limits shape as a per-period limit with a daily period', () => {
  const inv = actionToInvocation(net, ACCOUNT, { type: 'add_agent', agent: AGENT.toString('hex'), limits: { USDC: '50' }, expiresAt: 2_000_000_000 });
  assert.equal(inv.fn, 'add_agent');
  const policy = scValToNative(inv.args[1]) as {
    limits: Record<string, { limit: bigint; max_per_tx: bigint }>;
    period: bigint;
    recipients: string[];
    expires_at: bigint;
  };
  assert.deepEqual(policy.limits[USDC], { limit: 500_000_000n, max_per_tx: 0n });
  assert.equal(policy.period, 86_400n);
  assert.deepEqual(policy.recipients, []);
  assert.equal(policy.expires_at, 2_000_000_000n);
});

test('add_agent encodes v2 terms with sorted map keys', () => {
  const now = 1_900_000_000;
  const terms = parseAgentTerms(net, {
    limits: { USDC: { perPeriod: '50', perTx: '10' }, XLM: { perPeriod: '5.5' } },
    periodHours: 168,
    recipients: [G, OTHER_ACCOUNT, G],
  });
  assert.equal(terms.periodSec, 7 * 86_400);
  assert.deepEqual(terms.recipients, [G, OTHER_ACCOUNT]);
  const scv = agentPolicyScVal(terms, parseExpiry({ expiresInDays: 2 }, now));
  const keys = (scv.type === 'scvMap' ? (scv.map ?? []) : []).map((e) => (e.key.type === 'scvSymbol' ? Buffer.from(e.key.sym.bytes).toString() : ''));
  assert.deepEqual(keys, ['expires_at', 'limits', 'period', 'recipients']);
  const policy = scValToNative(scv) as { limits: Record<string, { limit: bigint; max_per_tx: bigint }>; expires_at: bigint; recipients: string[] };
  assert.deepEqual(policy.limits[USDC], { limit: 500_000_000n, max_per_tx: 100_000_000n });
  assert.deepEqual(policy.limits[XLM], { limit: 55_000_000n, max_per_tx: 0n });
  assert.equal(policy.expires_at, BigInt(now + 2 * 86_400));
  assert.deepEqual(policy.recipients, [G, OTHER_ACCOUNT]);
  // Token keys are in ScAddress order, as the host requires for a map.
  const tokenKeys = Object.keys(policy.limits);
  const sorted = [...tokenKeys].sort((a, b) => Buffer.compare(new Address(a).toScAddress().toXDR(), new Address(b).toScAddress().toXDR()));
  assert.deepEqual(tokenKeys, sorted);
});

test('agent terms are validated before anything is signed', () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{}, 'INVALID_AGENT'],
    [{ limits: [] }, 'INVALID_AGENT'],
    [{ limits: { USDC: '0' } }, 'INVALID_AMOUNT'],
    [{ limits: { USDC: '1.00000001' } }, 'INVALID_AMOUNT'],
    [{ limits: { USDC: { perPeriod: '10', perTx: '11' } } }, 'INVALID_AGENT'],
    [{ limits: { USDC: { perPeriod: '10', perTx: '-1' } } }, 'INVALID_AMOUNT'],
    [{ limits: { DOGE: '1' } }, 'UNSUPPORTED_ASSET'],
    [{ limits: { USDC: '1' }, periodHours: 0.5 }, 'INVALID_AGENT'],
    [{ limits: { USDC: '1' }, periodHours: 9000 }, 'INVALID_AGENT'],
    [{ limits: { USDC: '1' }, periodHours: 'daily' }, 'INVALID_AGENT'],
    [{ limits: { USDC: '1' }, recipients: G }, 'INVALID_AGENT'],
    [{ limits: { USDC: '1' }, recipients: ['nope'] }, 'INVALID_ACCOUNT'],
    [{ limits: { USDC: '1' }, recipients: Array.from({ length: 9 }, () => Keypair.random().publicKey()) }, 'INVALID_AGENT'],
  ];
  for (const [input, expected] of cases) {
    assert.throws(() => parseAgentTerms(net, input), code(expected), JSON.stringify(input).slice(0, 80));
  }
  const now = 1_900_000_000;
  for (const bad of [{}, { expiresAt: now }, { expiresAt: 'soon' }, { expiresInDays: 0 }, { expiresInDays: -1 }]) {
    assert.throws(() => parseExpiry(bad, now), code('INVALID_AGENT'), JSON.stringify(bad));
  }
  assert.equal(parseExpiry({ expiresAt: now + 5 }, now), now + 5);
});

// --- reading an agent back ----------------------------------------------------------

function status(over: Partial<Record<string, unknown>> = {}) {
  // What scValToNative makes of the contract's AgentStatus.
  return {
    grant: {
      policy: {
        limits: { [USDC]: { limit: 100_000_000n, max_per_tx: 50_000_000n } },
        period: 86_400n,
        recipients: [G],
        expires_at: 1_900_600_000n,
      },
      start: 1_900_000_000n,
      epoch: 2,
    },
    epoch: 2,
    now: 1_900_100_000n,
    window_start: 1_900_086_400n,
    window_end: 1_900_172_800n,
    spent: { [USDC]: 80_000_000n },
    ...over,
  };
}

test('an active agent reads back with its window, cap, recipients and what is left', () => {
  const a: AgentOnChain = decodeAgentStatus(net, status());
  const json = agentJson(AGENT, a);
  assert.equal(json.status, 'active');
  assert.equal(json.agentAddress, StrKey.encodeEd25519PublicKey(AGENT));
  assert.equal(json.periodHours, 24);
  assert.deepEqual(json.window, { start: new Date(1_900_086_400_000).toISOString(), end: new Date(1_900_172_800_000).toISOString() });
  assert.deepEqual(json.recipients, [G]);
  assert.deepEqual(json.epoch, { granted: 2, current: 2, valid: true });
  assert.deepEqual(json.limits, [
    {
      token: 'USDC',
      contract: USDC,
      perPeriod: '10.0000000',
      perTx: '5.0000000',
      spent: '8.0000000',
      remaining: '2.0000000',
      perDay: '10.0000000',
      spentToday: '8.0000000',
    },
  ]);
});

test('revoke_all and expiry show in the status, and nothing remains to spend', () => {
  const revoked = agentJson(AGENT, decodeAgentStatus(net, status({ epoch: 3 })));
  assert.equal(revoked.status, 'revoked');
  assert.deepEqual(revoked.epoch, { granted: 2, current: 3, valid: false });
  assert.equal(revoked.limits[0].remaining, '0.0000000');
  const expired = agentJson(AGENT, decodeAgentStatus(net, status({ now: 1_900_600_000n })));
  assert.equal(expired.status, 'expired');
  assert.equal(expired.active, false);
  const uncapped = decodeAgentStatus(net, status({ grant: { ...status().grant, policy: { ...status().grant.policy, limits: { [USDC]: { limit: 1n, max_per_tx: 0n } } } } }));
  assert.equal(agentJson(AGENT, uncapped).limits[0].perTx, null);
});

test('every contract error has an API code, and the numbers are stable', () => {
  assert.deepEqual(
    Object.entries(ACCOUNT_ERRORS).map(([n, [c]]) => `${n}:${c}`),
    [
      '1:UNKNOWN_AGENT',
      '2:AGENT_EXPIRED',
      '3:NOT_ALLOWED',
      '4:TOKEN_NOT_ALLOWED',
      '5:LIMIT_EXCEEDED',
      '6:INVALID_AMOUNT',
      '7:INVALID_AGENT',
      '8:AGENT_REVOKED',
      '9:RECIPIENT_NOT_ALLOWED',
      '10:PER_TX_LIMIT_EXCEEDED',
      '11:NOT_OWN_FUNDS',
      '12:POOL_NOT_ALLOWED',
      '13:INVALID_SWAPS',
    ],
  );
});

// --- rotating the owner ---------------------------------------------------------

test('rotate_owner needs a proof from the new key, and v3 accounts get it on-chain', () => {
  const next = ml_dsa44.keygen(new Uint8Array(32).fill(11));
  const proof = ml_dsa44.sign(rotationMessage(ACCOUNT), next.secretKey, { context: ROTATE_CONTEXT });
  const action = { type: 'rotate_owner', newOwner: Buffer.from(next.publicKey).toString('hex'), proof: Buffer.from(proof).toString('hex') };

  const v3 = actionToInvocation(net, ACCOUNT, action);
  assert.equal(v3.fn, 'rotate_owner');
  assert.equal(v3.args.length, 2);
  const second = v3.args[1];
  assert.ok(second.type === 'scvBytes' && Buffer.from(second.bytes.value).equals(Buffer.from(proof)));
  assert.doesNotThrow(() => checkAllowed(net, ACCOUNT, entry(ACCOUNT, 'rotate_owner', v3.args)));
  // Earlier accounts take the key alone; the API still checks the proof for them.
  assert.equal(actionToInvocation(net, ACCOUNT, action, 2).args.length, 1);

  assert.throws(() => actionToInvocation(net, ACCOUNT, { ...action, proof: undefined }), code('INVALID_PROOF'));
  // Made for another account, by another key, or over something else.
  const elsewhere = ml_dsa44.sign(rotationMessage(OTHER_ACCOUNT), next.secretKey, { context: ROTATE_CONTEXT });
  const byOther = ml_dsa44.sign(rotationMessage(ACCOUNT), ml_dsa44.keygen(new Uint8Array(32).fill(12)).secretKey, { context: ROTATE_CONTEXT });
  const noContext = ml_dsa44.sign(rotationMessage(ACCOUNT), next.secretKey);
  for (const bad of [elsewhere, byOther, noContext]) {
    assert.throws(() => actionToInvocation(net, ACCOUNT, { ...action, proof: Buffer.from(bad).toString('hex') }), code('INVALID_PROOF'), 'proof');
    assert.throws(() => actionToInvocation(net, ACCOUNT, { ...action, proof: Buffer.from(bad).toString('hex') }, 2), code('INVALID_PROOF'), 'v2 proof');
  }
});
