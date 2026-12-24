import { z } from 'zod';

export const bahtPattern = /^(?:0|[1-9][0-9]{0,16})(?:\.[0-9]{1,2})?$/;
const postgresBigIntMax = (1n << 63n) - 1n;

export const bahtToSatangSchema = z
  .string()
  .regex(bahtPattern)
  .transform((amount) => {
    const [baht, fraction = ''] = amount.split('.');
    return BigInt(baht) * 100n + BigInt(fraction.padEnd(2, '0'));
  })
  .pipe(z.bigint().positive().max(postgresBigIntMax))
  .transform(String);

export function satangToBaht(amount: string | bigint): string {
  const digits = String(amount).padStart(3, '0');
  return digits.slice(0, -2) + '.' + digits.slice(-2);
}

export function satangToBase(amountSatang: string): string {
  return (BigInt(amountSatang) * 10n ** 16n).toString();
}

export const depositStatuses = [
  'PENDING_PAYMENT',
  'CONFIRMED',
  'MINTED',
  'REVERSED',
  'FAILED',
  'EXPIRED',
] as const;

export type DepositStatus = (typeof depositStatuses)[number];
