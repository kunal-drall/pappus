import { PappusError } from './errors.ts';

/** Convert a decimal string to integer subunits, rejecting extra precision. */
export function toUnits(value: string, decimals: number, field = 'amount', allowZero = false): bigint {
  if (typeof value !== 'string' || !/^\d+(\.\d+)?$/.test(value.trim())) {
    throw new PappusError('INVALID_AMOUNT', `${field} must be a positive decimal string, e.g. "100.50"`);
  }
  const [whole, fraction = ''] = value.trim().split('.');
  if (fraction.length > decimals) {
    throw new PappusError('INVALID_AMOUNT', `${field} has more than ${decimals} decimal places`);
  }
  const units = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, '0') || '0');
  if (units <= 0n && !allowZero) throw new PappusError('INVALID_AMOUNT', `${field} must be greater than zero`);
  return units;
}

/** Convert integer subunits to a fixed-precision decimal string. */
export function fromUnits(units: bigint, decimals: number): string {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  const fraction = (abs % scale).toString().padStart(decimals, '0');
  return `${negative ? '-' : ''}${whole}${decimals > 0 ? `.${fraction}` : ''}`;
}

/** Stellar classic assets use 7 decimals ("stroops"). */
export const STELLAR_DECIMALS = 7;
export const toStroops = (value: string, field?: string): bigint => toUnits(value, STELLAR_DECIMALS, field);
export const fromStroops = (units: bigint): string => fromUnits(units, STELLAR_DECIMALS);
/** Parse an amount Horizon returned (may be zero). */
export const parseStroops = (value: string): bigint => toUnits(value, STELLAR_DECIMALS, 'amount', true);
