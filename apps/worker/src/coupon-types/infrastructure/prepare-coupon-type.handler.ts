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

const signerRowSchema = z.object({
  address: z.string(),
  key_ref: z.string(),
  next_nonce: z.string(),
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
    const signers = await connection.query(
      `SELECT address, key_ref, next_nonce::text FROM signer
       WHERE lower(address) = lower($1) AND enabled FOR UPDATE`,
      [chain.ownerAddress],
    );
    if (signers.length !== 1) throw new CouponOwnerSignerUnavailable();
    const signer = signerRowSchema.parse(signers[0]);
    const nonce = Math.max(
      Number(signer.next_nonce),
      await chain.pendingNonce(),
    );
    if (!Number.isSafeInteger(nonce) || nonce >= Number.MAX_SAFE_INTEGER) {
      throw new Error('Coupon signer nonce is out of range.');
    }
    const signed = await chain.signCreate(
      {
        name: step.name,
        startDate: BigInt(step.start_date),
        expireDate: BigInt(step.expire_date),
      },
      nonce,
      signer.key_ref,
    );
    await connection.query(
      `UPDATE signer SET next_nonce = $2, updated_at = clock_timestamp()
       WHERE address = $1`,
      [signer.address, nonce + 1],
    );
    // Worker commits this write with the outbox acknowledgement. Broadcast reads it after commit.
    await connection.query(
      `UPDATE operation_step SET signer_address = $2, nonce = $3, raw_tx = $4, tx_hash = $5
       WHERE id = $1`,
      [step.id, signer.address, nonce, Buffer.from(signed.raw), signed.hash],
    );
  };
}

class CouponOwnerSignerUnavailable extends Error {}
