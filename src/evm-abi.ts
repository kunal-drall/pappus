// Just enough Solidity ABI encoding to hand a wallet the two CCTP calls
// (approve, depositForBurnWithHook) as raw calldata, without an EVM library.

import { keccak_256 } from '@noble/hashes/sha3.js';
import { PappusError } from './errors.ts';

export type Hex = `0x${string}`;

const strip = (hex: string) => (hex.startsWith('0x') ? hex.slice(2) : hex);

export function selector(signature: string): string {
  return Buffer.from(keccak_256(new TextEncoder().encode(signature)).slice(0, 4)).toString('hex');
}

function uint(value: bigint | number): string {
  const v = BigInt(value);
  if (v < 0n || v >= 2n ** 256n) throw new PappusError('ABI_ERROR', 'uint out of range');
  return v.toString(16).padStart(64, '0');
}

function address(value: string): string {
  const hex = strip(value);
  if (!/^[0-9a-fA-F]{40}$/.test(hex)) throw new PappusError('INVALID_EVM_ADDRESS', `${value} is not an EVM address`);
  return hex.toLowerCase().padStart(64, '0');
}

function bytes32(value: string): string {
  const hex = strip(value);
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new PappusError('ABI_ERROR', 'bytes32 must be 32 bytes');
  return hex.toLowerCase();
}

function dynamicBytes(value: string): string {
  const hex = strip(value).toLowerCase();
  const length = hex.length / 2;
  const padded = hex.padEnd(Math.ceil(length / 32) * 64, '0');
  return uint(length) + padded;
}

export function encodeApprove(spender: string, amount: bigint): Hex {
  return `0x${selector('approve(address,uint256)')}${address(spender)}${uint(amount)}`;
}

export interface DepositForBurnWithHookArgs {
  amount: bigint;
  destinationDomain: number;
  mintRecipient: Hex;
  burnToken: string;
  destinationCaller: Hex;
  maxFee: bigint;
  minFinalityThreshold: number;
  hookData: Hex;
}

export const DEPOSIT_FOR_BURN_WITH_HOOK =
  'depositForBurnWithHook(uint256,uint32,bytes32,address,bytes32,uint256,uint32,bytes)';

export function encodeDepositForBurnWithHook(a: DepositForBurnWithHookArgs): Hex {
  const headSlots = 8;
  return `0x${selector(DEPOSIT_FOR_BURN_WITH_HOOK)}${[
    uint(a.amount),
    uint(a.destinationDomain),
    bytes32(a.mintRecipient),
    address(a.burnToken),
    bytes32(a.destinationCaller),
    uint(a.maxFee),
    uint(a.minFinalityThreshold),
    uint(headSlots * 32), // offset of hookData in the tail
    dynamicBytes(a.hookData),
  ].join('')}`;
}
