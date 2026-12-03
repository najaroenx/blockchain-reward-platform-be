import { z } from 'zod';

export const pointDecimals = 18;
export const pointSymbol = /^[A-Z][A-Z0-9]{1,10}$/;

export const createPointTypeSchema = z.strictObject({
  name: z
    .string()
    .transform((value) => value.normalize('NFC').trim())
    .refine((value) => {
      const length = [...value].length;
      return length >= 1 && length <= 60 && !value.includes('\u0000');
    }),
  symbol: z.string().regex(pointSymbol),
  decimals: z.literal(pointDecimals),
});

export const acceptedPointTypeSchema = createPointTypeSchema.safeExtend({
  pointTypeId: z.string(),
  operationId: z.string(),
  status: z.literal('REQUESTED'),
});

export type CreatePointType = z.infer<typeof createPointTypeSchema>;
export type AcceptedPointType = z.infer<typeof acceptedPointTypeSchema>;
