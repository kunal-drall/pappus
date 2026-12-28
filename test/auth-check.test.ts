// The browser's check on what an owner or agent key signs (web/assets/auth-check.js),
// against authorization entries and payloads built the way src/account.ts builds them.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Address, Keypair, Networks, StrKey, authorizeEntry, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { agentPolicyScVal } from '../src/account.ts';

// A browser module without type declarations: loaded through a computed specifier.
const modulePath = new URL('../web/assets/auth-check.js', import.meta.url).href;
const { checkPrepared, addressBytes } = (await import(modulePath)) as {
  checkPrepared: (account: string, action: Record<string, unknown>, prepared: Record<string, unknown>) => Promise<Uint8Array>;
  addressBytes: (address: string) => { version: number; key: Uint8Array };
};

const account = StrKey.encodeContract(Buffer.alloc(32, 7));
const token = StrKey.encodeContract(Buffer.alloc(32, 9));
const recipient = Keypair.random().publicKey();
const agent = Buffer.alloc(32, 3).toString('hex');

function invocation(contract: string, fn: string, args: xdr.ScVal[], subs: xdr.SorobanAuthorizedInvocation[] = []) {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args }),
    ),
    subInvocations: subs,
  });
}

function entry(inv: xdr.SorobanAuthorizedInvocation, { v2 = false, address = account } = {}) {
  const creds = new xdr.SorobanAddressCredentials({
    address: new Address(address).toScAddress(),
    nonce: xdr.Int64.fromString('8817345634129'),
    signatureExpirationLedger: 0,
    signature: xdr.ScVal.scvVoid(),
  });
  return new xdr.SorobanAuthorizationEntry({
    credentials: v2 ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(creds) : xdr.SorobanCredentials.sorobanCredentialsAddress(creds),
    rootInvocation: inv,
  });
}

/** What POST /v1/accounts/:a/calls returns: the entry and the payload the SDK would have signed. */
async function prepared(e: xdr.SorobanAuthorizationEntry, validUntilLedger = 123456) {
  let payload: Uint8Array = new Uint8Array();
  await authorizeEntry(
    e,
    async (_preimage: unknown, p: Uint8Array) => {
      payload = p;
      return { signatureScVal: xdr.ScVal.scvVoid() };
    },
    validUntilLedger,
    Networks.TESTNET,
  );
  return { authEntry: e.toXDR('base64'), payload: Buffer.from(payload).toString('hex'), validUntilLedger };
}

const transferInv = (amount: bigint, to = recipient) =>
  invocation(token, 'transfer', [new Address(account).toScVal(), new Address(to).toScVal(), nativeToScVal(amount, { type: 'i128' })]);
// The owner approves 50 USDC a day, at most 10 a payment, to one recipient, for 30 days.
const approved = { limits: { USDC: { perPeriod: '50', perTx: '10' } }, periodHours: 24, recipients: [recipient], expiresInDays: 30 };
const policy = (perPeriod = 500_000_000n, periodSec = 86_400) =>
  agentPolicyScVal(
    { limits: [{ code: 'USDC', contract: token, perPeriod, perTx: 100_000_000n }], periodSec, recipients: [recipient] },
    Math.floor(Date.now() / 1000) + 30 * 86_400,
  );
const addAgentInv = (key = agent, terms = policy()) => invocation(account, 'add_agent', [xdr.ScVal.scvBytes(Buffer.from(key, 'hex')), terms]);
const addAgent = { type: 'add_agent', agent, ...approved };

test('addresses decode to their 32-byte keys', () => {
  assert.deepEqual(Buffer.from(addressBytes(account).key), Buffer.alloc(32, 7));
  assert.deepEqual(Buffer.from(addressBytes(recipient).key), Buffer.from(StrKey.decodeEd25519PublicKey(recipient)));
});

test('the payload the SDK signs is recomputed in the browser, for v1 and v2 credentials', async () => {
  for (const v2 of [false, true]) {
    const p = await prepared(entry(addAgentInv(), { v2 }));
    const payload = await checkPrepared(account, addAgent, p);
    assert.equal(Buffer.from(payload).toString('hex'), p.payload, v2 ? 'v2' : 'v1');
  }
  const t = await prepared(entry(transferInv(12_500_000n)));
  await checkPrepared(account, { type: 'transfer', token: 'USDC', to: recipient, amount: '1.25' }, t);
  for (const [action, inv] of [
    [{ type: 'remove_agent', agent }, invocation(account, 'remove_agent', [xdr.ScVal.scvBytes(Buffer.from(agent, 'hex'))])],
    [{ type: 'revoke_all' }, invocation(account, 'revoke_all', [])],
    [{ type: 'rotate_owner', newOwner: 'ab'.repeat(1312), proof: 'cd'.repeat(2420) }, invocation(account, 'rotate_owner', [xdr.ScVal.scvBytes(Buffer.from('ab'.repeat(1312), 'hex'))])],
    [
      { type: 'rotate_owner', newOwner: 'ab'.repeat(1312), proof: 'cd'.repeat(2420) },
      invocation(account, 'rotate_owner', [xdr.ScVal.scvBytes(Buffer.from('ab'.repeat(1312), 'hex')), xdr.ScVal.scvBytes(Buffer.from('cd'.repeat(2420), 'hex'))]),
    ],
  ] as const) {
    await checkPrepared(account, action, await prepared(entry(inv)));
  }
});

test('anything other than the asked-for action, or a payload for something else, is refused', async () => {
  const refused = (promise: Promise<unknown>, pattern: RegExp) =>
    assert.rejects(promise, (e: Error & { code?: string }) => e.code === 'AUTH_MISMATCH' && pattern.test(e.message));

  const rotate = await prepared(entry(invocation(account, 'rotate_owner', [xdr.ScVal.scvBytes(Buffer.alloc(1312, 1))])));
  await refused(checkPrepared(account, addAgent, rotate), /rotate_owner where add_agent was asked for/);
  const rotation = { type: 'rotate_owner', newOwner: '01'.repeat(1312), proof: 'cd'.repeat(2420) };
  const otherProof = invocation(account, 'rotate_owner', [xdr.ScVal.scvBytes(Buffer.alloc(1312, 1)), xdr.ScVal.scvBytes(Buffer.alloc(2420, 2))]);
  await refused(checkPrepared(account, rotation, await prepared(entry(otherProof))), /rotation proof/);

  const t = await prepared(entry(transferInv(12_500_000n)));
  await refused(checkPrepared(account, { type: 'transfer', to: recipient, amount: '12.5' }, t), /amount/);
  await refused(checkPrepared(account, { type: 'transfer', to: Keypair.random().publicKey(), amount: '1.25' }, t), /recipient/);

  // A wider allowance, a longer period or another recipient than the owner approved.
  await refused(checkPrepared(account, addAgent, await prepared(entry(addAgentInv(agent, policy(5_000_000_000n))))), /limits/);
  await refused(checkPrepared(account, addAgent, await prepared(entry(addAgentInv(agent, policy(undefined, 7 * 86_400))))), /period/);
  await refused(checkPrepared(account, { ...addAgent, recipients: [] }, await prepared(entry(addAgentInv()))), /recipients/);
  await refused(checkPrepared(account, { ...addAgent, expiresInDays: 1 }, await prepared(entry(addAgentInv()))), /expiry/);

  const other = await prepared(entry(addAgentInv('11'.repeat(32))));
  await refused(checkPrepared(account, addAgent, other), /agent key/);

  // The right entry with another entry's payload: the signature would authorize something else.
  const right = await prepared(entry(addAgentInv()));
  await refused(checkPrepared(account, addAgent, { ...right, payload: rotate.payload }), /payload/);
  await refused(checkPrepared(account, addAgent, { ...right, validUntilLedger: right.validUntilLedger + 1 }), /payload/);

  const foreign = await prepared(entry(addAgentInv(), { address: StrKey.encodeContract(Buffer.alloc(32, 8)) }));
  await refused(checkPrepared(account, addAgent, foreign), /another account/);

  const nested = await prepared(entry(invocation(account, 'revoke_all', [], [transferInv(1n)])));
  await refused(checkPrepared(account, { type: 'revoke_all' }, nested), /extra calls/);

  await refused(checkPrepared(account, addAgent, { ...right, authEntry: 'AAAA' }), /cut short|address/);
});

test('set_swaps is signed only for the router and pools the page named', async () => {
  const refused = (promise: Promise<unknown>, pattern: RegExp) =>
    assert.rejects(promise, (e: Error & { code?: string }) => e.code === 'AUTH_MISMATCH' && pattern.test(e.message));
  const router = StrKey.encodeContract(Buffer.alloc(32, 11));
  const pools = [StrKey.encodeContract(Buffer.alloc(32, 12)), StrKey.encodeContract(Buffer.alloc(32, 13))];
  const addr = (a: string) => new Address(a).toScVal();
  const setSwaps = (r: string, p: string[]) => invocation(account, 'set_swaps', [addr(r), xdr.ScVal.scvVec(p.map(addr))]);
  const action = { type: 'set_swaps', router, pools };

  await checkPrepared(account, action, await prepared(entry(setSwaps(router, pools))));
  await checkPrepared(account, { type: 'set_swaps', router, disable: true }, await prepared(entry(setSwaps(router, []))));
  const rogue = StrKey.encodeContract(Buffer.alloc(32, 14));
  await refused(checkPrepared(account, action, await prepared(entry(setSwaps(rogue, pools)))), /router/);
  await refused(checkPrepared(account, action, await prepared(entry(setSwaps(router, [pools[0], rogue])))), /pools/);
  await refused(checkPrepared(account, action, await prepared(entry(setSwaps(router, [...pools, rogue])))), /pools/);
  await refused(checkPrepared(account, { type: 'set_swaps', router, disable: true }, await prepared(entry(setSwaps(router, pools)))), /pools/);
});
