import { signOperationStep } from '../../infrastructure/sign-operation-step';
import { z } from 'zod';
import { OperationHandler } from '../../runtime/outbox';
import { CouponTypeChain } from '../application/coupon-type-chain.port';

export const couponTypeCreateKind = 'COUPON_TYPE_CREATE';

const couponStepSchema = z.object({
  id: z.string(),
  name: z.string(),
  start_date: z.string(),
  expire_date: z.string(),
});

export function prepareCouponType(chain: CouponTypeChain): OperationHandler {
  return async (connection, job) => {
    const steps = await connection.query(
      `SELECT step.id, coupon.name,
              extract(epoch FROM coupon.starts_at)::bigint::text AS start_date,
              extract(epoch FROM coupon.expires_at)::bigint::text AS expire_date
       FROM operation o
       JOIN coupon_type coupon ON coupon.id = o.subject_id
       JOIN operation_step step ON step.operation_id = o.id
       WHERE o.id = $1 AND o.kind = $2 AND o.status = 'PENDING'
         AND o.actor_scope = 'merchant:' || coupon.merchant_id
         AND coupon.status = 'REQUESTED' AND step.name = 'createCouponType'
         AND step.status = 'PENDING' AND step.raw_tx IS NULL
       FOR UPDATE OF o, step`,
      [job.operationId, couponTypeCreateKind],
    );
    const step = couponStepSchema.parse(steps[0]);
    await signOperationStep(connection, step.id, chain, (nonce, keyRef) =>
      chain.signCreate(
        {
          name: step.name,
          startDate: BigInt(step.start_date),
          expireDate: BigInt(step.expire_date),
        },
        nonce,
        keyRef,
      ),
    );
  };
}
