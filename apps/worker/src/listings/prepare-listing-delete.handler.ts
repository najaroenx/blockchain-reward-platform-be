import { z } from 'zod';
import { OperationHandler, WorkerTransaction } from '../runtime/outbox';
import { MarketplaceChainPort } from './marketplace-chain';
import { signSellerStep } from './sign-seller-step';

export const listingDeleteKind = 'LISTING_DELETE';
export const listingDeleteTopic = 'listing.delete.v1';
export const delistCouponStepName = 'delistCoupon';

const addressPattern = /^0x[0-9a-fA-F]{40}$/;
const uintPattern = /^(0|[1-9][0-9]{0,77})$/;

const listingDeleteTargetSchema = z.object({
  operation_id: z.string(),
  operation_status: z.enum(['PENDING', 'SUBMITTED', 'ORPHANED']),
  listing_id: z.string(),
  seller_kind: z.enum(['MERCHANT', 'CUSTOMER']),
  seller_id: z.string(),
  wallet_address: z.string().regex(addressPattern),
  wallet_key_ref: z.string().min(1),
  marketplace_address: z.string().regex(addressPattern),
  chain_listing_id: z.string().regex(uintPattern),
  step_id: z.string(),
  step_status: z.string(),
  step_signed: z.boolean(),
});

export type ListingDeleteTarget = z.infer<typeof listingDeleteTargetSchema>;

export class ListingDeleteNotReady extends Error {
  constructor(message = 'Listing delete operation is not ready for signing.') {
    super(message);
  }
}

const targetSql = `
  SELECT o.id AS operation_id,
         o.status AS operation_status,
         l.id AS listing_id,
         l.seller_kind,
         l.seller_id,
         lower(w.address) AS wallet_address,
         coalesce(w.kms_key_ref, w.key_ref) AS wallet_key_ref,
         lower(lc.contract_address) AS marketplace_address,
         lc.chain_listing_id,
         s1.id AS step_id,
         s1.status AS step_status,
         (s1.raw_tx IS NOT NULL) AS step_signed
    FROM operation o
    JOIN listing l ON l.id = o.subject_id
    JOIN listing_chain lc ON lc.listing_id = l.id
    JOIN operation_step s1
      ON s1.operation_id = o.id AND s1.step_index = 1 AND s1.name = $2
    JOIN wallet w
      ON w.owner_kind = l.seller_kind AND w.owner_id = l.seller_id
   WHERE o.id = $1
     AND o.kind = $3
     AND o.status IN ('PENDING', 'SUBMITTED', 'ORPHANED')
     AND l.status = 'ACTIVE'
     AND lc.close_reason IS NULL
     AND lower(lc.contract_address) = lower($4)
     AND (
       o.actor_scope = lower(l.seller_kind) || ':' || l.seller_id
       OR o.actor_scope ~ '^admin:.+$'
     )
     AND o.payload->>'listingId' = l.id
     AND w.status = 'LIVE'
     AND w.address <> '0x' || repeat('0', 40)
     AND NOT EXISTS (
       SELECT 1 FROM operation_step extra
        WHERE extra.operation_id = o.id AND extra.id <> s1.id
     )
   FOR UPDATE OF o, s1, l, lc
   FOR SHARE OF w`;

export async function loadListingDeleteTarget(
  db: WorkerTransaction,
  operationId: string,
  marketplaceAddress: string,
): Promise<ListingDeleteTarget> {
  const rows = await db.query(targetSql, [
    operationId,
    delistCouponStepName,
    listingDeleteKind,
    marketplaceAddress,
  ]);
  if (rows.length !== 1) {
    throw new ListingDeleteNotReady();
  }
  return listingDeleteTargetSchema.parse(rows[0]);
}

export function prepareListingDelete(
  chain: Pick<
    MarketplaceChainPort,
    'marketplaceAddress' | 'pendingNonce' | 'signDelistCoupon'
  >,
): OperationHandler {
  return async (db, job) => {
    if (job.topic !== listingDeleteTopic) {
      throw new Error(`Unexpected listing delete topic ${job.topic}.`);
    }

    const target = await loadListingDeleteTarget(
      db,
      job.operationId,
      chain.marketplaceAddress,
    );
    if (
      target.operation_status !== 'PENDING' ||
      target.step_status !== 'PENDING' ||
      target.step_signed
    ) {
      throw new ListingDeleteNotReady();
    }

    await signSellerStep(
      db,
      {
        stepId: target.step_id,
        sellerWalletAddress: target.wallet_address,
        walletKeyRef: target.wallet_key_ref,
      },
      chain,
      (nonce, keyRef) =>
        chain.signDelistCoupon({
          sellerAddress: target.wallet_address,
          chainListingId: BigInt(target.chain_listing_id),
          nonce,
          keyRef,
        }),
    );
  };
}
