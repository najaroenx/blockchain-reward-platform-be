import { z } from 'zod';

export const amountSatangPattern = /^[1-9][0-9]{0,18}$/;
const postgresBigIntMax = (1n << 63n) - 1n;

export const amountSatangSchema = z
  .string()
  .regex(amountSatangPattern)
  .pipe(z.string().refine((value) => BigInt(value) <= postgresBigIntMax));

export function satangToBase(amountSatang: string): string {
  return (BigInt(amountSatang) * 10n ** 16n).toString();
}

export function depositScope(merchantId: string): string {
  return `merchant:${merchantId}:POST:/v1/deposits`;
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
