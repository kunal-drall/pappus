import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@stellar/stellar-sdk';
import { contractToBytes32, forwardable, forwarderHookData, messageHeader } from '../src/cctp.ts';
import { DEPOSIT_FOR_BURN_WITH_HOOK, encodeApprove, encodeDepositForBurnWithHook, selector } from '../src/evm-abi.ts';
import { network } from '../src/config.ts';
import { PappusError } from '../src/errors.ts';

const RECIPIENT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7)).publicKey();
const FORWARDER = network('testnet').cctp.forwarder;

test('function selectors match well-known values', () => {
  assert.equal(selector('approve(address,uint256)'), '095ea7b3');
  assert.equal(selector('transfer(address,uint256)'), 'a9059cbb');
});

test('hook data follows Circle\'s CctpForwarder layout', () => {
  const hook = Buffer.from(forwarderHookData(RECIPIENT).slice(2), 'hex');
  assert.equal(hook.length, 32 + 56);
  assert.ok(hook.subarray(0, 24).every((b) => b === 0), 'bytes 0-23 reserved, zero');
  assert.equal(hook.readUInt32BE(24), 0, 'version 0');
  assert.equal(hook.readUInt32BE(28), 56, 'recipient length');
  assert.equal(hook.subarray(32).toString('utf8'), RECIPIENT);
});

test('hook data rejects anything that is not a Stellar address', () => {
  assert.throws(() => forwarderHookData('0x1234'), PappusError);
  assert.throws(() => forwarderHookData(RECIPIENT.slice(0, -1) + 'A'), PappusError);
});

test('forwarder converts to the 32-byte contract id', () => {
  const b32 = contractToBytes32(FORWARDER);
  assert.match(b32, /^0x[0-9a-f]{64}$/);
  assert.throws(() => contractToBytes32(RECIPIENT), PappusError, 'an account is not a contract');
});

test('approve calldata', () => {
  const data = encodeApprove('0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA', 1_000_000n);
  assert.equal(
    data,
    '0x095ea7b3' +
      '0000000000000000000000008fe6b999dc680ccfdd5bf7eb0974218be2542daa' +
      '00000000000000000000000000000000000000000000000000000000000f4240',
  );
});

test('depositForBurnWithHook calldata layout', () => {
  const forwarder = contractToBytes32(FORWARDER);
  const hookData = forwarderHookData(RECIPIENT);
  const data = encodeDepositForBurnWithHook({
    amount: 5_000_000n,
    destinationDomain: 27,
    mintRecipient: forwarder,
    burnToken: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    destinationCaller: forwarder,
    maxFee: 500n,
    minFinalityThreshold: 2000,
    hookData,
  });
  const bytes = Buffer.from(data.slice(2), 'hex');
  const word = (i: number) => bytes.subarray(4 + i * 32, 4 + (i + 1) * 32).toString('hex');
  const uintAt = (i: number) => BigInt(`0x${word(i)}`);

  assert.equal(bytes.subarray(0, 4).toString('hex'), selector(DEPOSIT_FOR_BURN_WITH_HOOK));
  assert.equal(uintAt(0), 5_000_000n);
  assert.equal(uintAt(1), 27n);
  assert.equal(`0x${word(2)}`, forwarder, 'mintRecipient is the forwarder');
  assert.equal(word(3), '000000000000000000000000036cbd53842c5426634e7929541ec2318f3dcf7e');
  assert.equal(`0x${word(4)}`, forwarder, 'destinationCaller is the forwarder');
  assert.equal(uintAt(5), 500n);
  assert.equal(uintAt(6), 2000n);
  assert.equal(uintAt(7), 256n, 'hookData offset is 8 words');
  assert.equal(uintAt(8), 88n, 'hookData length');
  assert.equal(bytes.subarray(4 + 9 * 32, 4 + 9 * 32 + 88).toString('hex'), hookData.slice(2));
  assert.equal(bytes.length, 4 + 9 * 32 + 96, 'hookData padded to a 32-byte boundary');
});

/** A CCTP V2 message: 148-byte header, then a body. */
function cctpMessage(destinationDomain: number, destinationCaller: string, nonceByte: number): string {
  const header = Buffer.alloc(148);
  header.writeUInt32BE(1, 0); // version
  header.writeUInt32BE(6, 4); // source: Base Sepolia
  header.writeUInt32BE(destinationDomain, 8);
  header.fill(nonceByte, 12, 44);
  Buffer.from(destinationCaller.slice(2), 'hex').copy(header, 108);
  return `0x${Buffer.concat([header, Buffer.alloc(100, 9)]).toString('hex')}`;
}

test('message header: destination domain, nonce and caller', () => {
  const forwarder = contractToBytes32(FORWARDER);
  const header = messageHeader(cctpMessage(27, forwarder, 0xaa));
  assert.equal(header?.destinationDomain, 27);
  assert.equal(header?.nonce, `0x${'aa'.repeat(32)}`);
  assert.equal(header?.destinationCaller, forwarder);
  assert.equal(messageHeader('0x'), null, 'a message not yet attested has no bytes');
  assert.equal(messageHeader('0x1234'), null);
});

test('every attested message for the Stellar forwarder is minted, not just the first', () => {
  const forwarder = contractToBytes32(FORWARDER);
  const other = `0x${'11'.repeat(32)}`;
  const { ready, waiting } = forwardable(
    [
      { status: 'complete', message: cctpMessage(0, forwarder, 1), attestation: '0x01' }, // to Ethereum
      { status: 'complete', message: cctpMessage(27, forwarder, 2), attestation: '0x02' },
      { status: 'complete', message: cctpMessage(27, other, 3), attestation: '0x03' }, // another caller
      { status: 'pending_confirmations', message: '0x', attestation: 'PENDING' },
      { status: 'complete', message: cctpMessage(27, forwarder.toUpperCase().replace('0X', '0x'), 4), attestation: '0x04' },
    ],
    27,
    forwarder,
  );
  assert.deepEqual(ready.map((m) => m.attestation), ['0x02', '0x04']);
  assert.deepEqual(ready.map((m) => m.nonce), [`0x${'02'.repeat(32)}`, `0x${'04'.repeat(32)}`]);
  assert.equal(waiting, 1);
});
