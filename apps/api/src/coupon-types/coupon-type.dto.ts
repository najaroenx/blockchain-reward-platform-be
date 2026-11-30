import { z } from 'zod';

const uint256Max = (1n << 256n) - 1n;
const decimal = /^\d{1,78}$/;

export function formatThaiDate(date: Date): string {
  return (
    new Date(date.getTime() + 7 * 60 * 60 * 1000).toISOString().slice(0, 19) +
    '+07:00'
  );
}

const thaiDate = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.0+)?\+07:00$/,
    'ใช้เวลาไทย +07:00 และวินาทีเต็ม',
  )
  .refine((value) => {
    const instant = new Date(value);
    return (
      Number.isFinite(instant.getTime()) &&
      instant.getTime() >= 0 &&
      formatThaiDate(instant).slice(0, 19) === value.slice(0, 19)
    );
  }, 'วันที่ไม่ถูกต้อง')
  .transform((value) => formatThaiDate(new Date(value)));

export const createCouponTypeSchema = z
  .strictObject({
    name: z
      .string()
      .transform((value) => value.normalize('NFC').trim())
      .refine((value) => {
        const length = [...value].length;
        return !value.includes('\u0000') && length >= 1 && length <= 120;
      }, 'ชื่อต้องยาว 1–120 ตัวอักษร'),
    faceValue: z
      .string()
      .refine(
        (value) => decimal.test(value) && BigInt(value) <= uint256Max,
        'faceValue ต้องเป็นข้อความเลขจำนวนเต็มในช่วง uint256',
      )
      .transform((value) => BigInt(value).toString()),
    totalSupply: z.number().int().min(1).max(1_000_000),
    startsAt: thaiDate,
    expiresAt: thaiDate,
  })
  .refine(
    ({ startsAt, expiresAt }) => Date.parse(startsAt) < Date.parse(expiresAt),
    {
      path: ['startsAt'],
      message: 'startsAt ต้องอยู่ก่อน expiresAt',
    },
  );

export type CreateCouponType = z.infer<typeof createCouponTypeSchema>;

export const acceptedCouponTypeSchema = createCouponTypeSchema.safeExtend({
  couponTypeId: z.string(),
  operationId: z.string(),
  status: z.literal('REQUESTED'),
});

export type AcceptedCouponType = z.infer<typeof acceptedCouponTypeSchema>;

export const couponStatuses = [
  'REQUESTED',
  'LIVE',
  'FAILED',
  'RETIRED',
] as const;
export const couponStatusSchema = z.enum(couponStatuses);
export type CouponStatus = z.infer<typeof couponStatusSchema>;

export interface CouponTypeView extends CreateCouponType {
  couponTypeId: string;
  status: CouponStatus;
  issuedCount: number;
  remainingSupply: number;
  chain: { contractAddress: string; chainTypeId: string } | null;
}
