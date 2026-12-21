import { z } from 'zod';

export const redeemTypeIdPattern = /^[1-9][0-9]{0,77}$/;
export const redeemTypeIdSchema = z
  .string()
  .regex(redeemTypeIdPattern)
  .pipe(z.string().refine((value) => BigInt(value) < 1n << 256n));

export const redeemAmount = '1';
