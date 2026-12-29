import { z } from 'zod';

export const pointDecimals = 18;
export const pointSymbol = /^[A-Z][A-Z0-9]{1,10}$/;

const programDate = z.iso
  .datetime({ precision: 0 })
  .refine((value) => Date.parse(value) >= 0);
const businessSchema = z.discriminatedUnion('model', [
  z
    .strictObject({
      model: z.literal(1),
      programStartAt: programDate,
      programExpireAt: programDate,
    })
    .refine((value) => value.programExpireAt > value.programStartAt),
  z.strictObject({ model: z.literal(2), lotPolicy: z.literal('FEFO_ONLY') }),
  z.strictObject({ model: z.literal(3), lotPolicy: z.literal('USER_SELECT') }),
  z.strictObject({
    model: z.literal(4),
    lotPolicy: z.enum(['FEFO_ONLY', 'USER_SELECT']),
  }),
]);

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
  business: businessSchema.optional(),
});

export const acceptedPointTypeSchema = createPointTypeSchema.safeExtend({
  pointTypeId: z.string(),
  operationId: z.string(),
  status: z.literal('REQUESTED'),
});

export type CreatePointType = z.infer<typeof createPointTypeSchema>;
export type AcceptedPointType = z.infer<typeof acceptedPointTypeSchema>;
