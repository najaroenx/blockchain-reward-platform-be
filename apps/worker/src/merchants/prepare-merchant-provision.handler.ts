import { z } from 'zod';
import { signSellerStep } from '../listings/sign-seller-step';
import { OperationHandler, WorkerTransaction } from '../runtime/outbox';
import { MerchantProvisionChainPort } from './merchant-provision-chain';

export const merchantProvisionKind = 'MERCHANT_PROVISION';
export const merchantProvisionTopic = 'merchant.provision.v1';
export const whitelistStepName = 'whitelistMerchant';
export const approvalStepName = 'setApprovalForAll';

const targetSchema = z.object({
  operation_status: z.enum(['PENDING', 'SUBMITTED', 'ORPHANED']),
  wallet_address: z.string().regex(/^0x[0-9a-f]{40}$/),
  wallet_key_ref: z.string().min(1),
  step1_id: z.string(),
  step1_status: z.string(),
  step1_signed: z.boolean(),
  step2_id: z.string(),
  step2_status: z.string(),
  step2_signed: z.boolean(),
});

export type MerchantProvisionTarget = z.infer<typeof targetSchema>;

export class MerchantProvisionNotReady extends Error {
  readonly name = 'MerchantProvisionNotReady';

  constructor() {
    super('Merchant provision operation is not ready for this step.');
  }
}

export async function loadMerchantProvisionTarget(
  db: WorkerTransaction,
  operationId: string,
): Promise<MerchantProvisionTarget> {
  const rows = await db.query(
    `SELECT o.status AS operation_status,
            lower(w.address) AS wallet_address,
            coalesce(w.kms_key_ref, w.key_ref) AS wallet_key_ref,
            s1.id AS step1_id,
            s1.status AS step1_status,
            (s1.raw_tx IS NOT NULL) AS step1_signed,
            s2.id AS step2_id,
            s2.status AS step2_status,
            (s2.raw_tx IS NOT NULL) AS step2_signed
       FROM operation o
       JOIN merchant m ON m.id = o.subject_id AND m.status = 'PENDING'
       JOIN wallet w
         ON w.owner_kind = 'MERCHANT' AND w.owner_id = m.id AND w.status = 'REQUESTED'
       JOIN operation_step s1
         ON s1.operation_id = o.id AND s1.step_index = 1 AND s1.name = $3
       JOIN operation_step s2
         ON s2.operation_id = o.id AND s2.step_index = 2 AND s2.name = $4
      WHERE o.id = $1 AND o.kind = $2
        AND o.status IN ('PENDING', 'SUBMITTED', 'ORPHANED')
        FOR UPDATE OF o, s1, s2
        FOR SHARE OF m, w`,
    [operationId, merchantProvisionKind, whitelistStepName, approvalStepName],
  );
  if (rows.length !== 1) throw new MerchantProvisionNotReady();
  return targetSchema.parse(rows[0]);
}

export function prepareMerchantProvision(
  chain: MerchantProvisionChainPort,
): OperationHandler {
  return async (db, job) => {
    if (job.topic !== merchantProvisionTopic) {
      throw new Error(`Unexpected merchant provision topic ${job.topic}.`);
    }
    const target = await loadMerchantProvisionTarget(db, job.operationId);
    if (
      target.operation_status !== 'PENDING' ||
      target.step1_status !== 'PENDING' ||
      target.step1_signed ||
      target.step2_status !== 'PENDING' ||
      target.step2_signed
    ) {
      throw new MerchantProvisionNotReady();
    }
    // The Worker commits this signature with the outbox acknowledgement, before any broadcast.
    await signSellerStep(
      db,
      {
        stepId: target.step1_id,
        sellerWalletAddress: chain.ownerAddress,
        walletKeyRef: chain.ownerKeyRef,
      },
      chain,
      (nonce) => chain.signWhitelist(target.wallet_address, nonce),
    );
  };
}
