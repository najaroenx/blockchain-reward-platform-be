import { z } from 'zod';
import { OperationHandler, WorkerTransaction } from '../runtime/outbox';
import { MarketplaceChainPort } from './marketplace-chain';
import { signSellerStep } from './sign-seller-step';

export const listingCreateKind = 'LISTING_CREATE';
export const listingCreateTopic = 'listing.create.v1';
export const setApprovalStepName = 'setApprovalForAll';
export const listCouponStepName = 'listCoupon';

const addressPattern = /^0x[0-9a-fA-F]{40}$/;
const uintPattern = /^(0|[1-9][0-9]{0,77})$/;

const listingCreateTargetSchema = z.object({
  operation_id: z.string(),
  operation_status: z.enum(['PENDING', 'SUBMITTED', 'ORPHANED']),
  listing_id: z.string(),
  seller_kind: z.enum(['MERCHANT', 'CUSTOMER']),
  seller_id: z.string(),
  unit_price: z.string().regex(uintPattern),
  quantity: z.coerce.number().int().min(1).max(500),
  wallet_address: z.string().regex(addressPattern),
  wallet_key_ref: z.string().min(1),
  coupon_contract_address: z.string().regex(addressPattern),
  chain_type_id: z.string().regex(uintPattern),
  payment_kind: z.enum(['THB', 'POINT']),
  point_type_id: z.string().nullable(),
  payload_payment_token: z.string().nullable(),
  point_token_address: z.string().nullable(),
  point_type_status: z.string().nullable(),
  step1_id: z.string(),
  step1_status: z.string(),
  step1_signed: z.boolean(),
  step2_id: z.string(),
  step2_status: z.string(),
  step2_signed: z.boolean(),
});

export type ListingCreateTarget = z.infer<typeof listingCreateTargetSchema>;

export class ListingCreateNotReady extends Error {
  constructor(message = 'Listing create operation is not ready for signing.') {
    super(message);
  }
}

const targetSql = `
  SELECT o.id AS operation_id,
         o.status AS operation_status,
         l.id AS listing_id,
         l.seller_kind,
         l.seller_id,
         l.unit_price,
         l.quantity,
         lower(w.address) AS wallet_address,
         coalesce(w.kms_key_ref, w.key_ref) AS wallet_key_ref,
         lower(ctc.contract_address) AS coupon_contract_address,
         ctc.chain_type_id,
         coalesce(o.payload->>'paymentKind', 'THB') AS payment_kind,
         o.payload->>'pointTypeId' AS point_type_id,
         lower(nullif(o.payload->>'paymentTokenAddress', '')) AS payload_payment_token,
         lower(ptc.contract_address) AS point_token_address,
         pt.status AS point_type_status,
         s1.id AS step1_id,
         s1.status AS step1_status,
         (s1.raw_tx IS NOT NULL) AS step1_signed,
         s2.id AS step2_id,
         s2.status AS step2_status,
         (s2.raw_tx IS NOT NULL) AS step2_signed
    FROM operation o
    JOIN listing l ON l.id = o.subject_id
    JOIN operation_step s1
      ON s1.operation_id = o.id AND s1.step_index = 1 AND s1.name = $2
    JOIN operation_step s2
      ON s2.operation_id = o.id AND s2.step_index = 2 AND s2.name = $3
    JOIN wallet w
      ON w.owner_kind = l.seller_kind AND w.owner_id = l.seller_id
    JOIN coupon_type ct ON ct.id = l.coupon_type_id
    JOIN coupon_type_chain ctc ON ctc.coupon_type_id = ct.id
    LEFT JOIN point_type pt ON pt.id = o.payload->>'pointTypeId'
    LEFT JOIN point_type_chain ptc ON ptc.point_type_id = pt.id
   WHERE o.id = $1
     AND o.kind = $4
     AND o.status IN ('PENDING', 'SUBMITTED', 'ORPHANED')
     AND l.status = 'PENDING'
     AND o.actor_scope = lower(l.seller_kind) || ':' || l.seller_id
     AND o.payload->>'listingId' = l.id
     AND lower(coalesce(o.payload->>'sellerWalletAddress', '')) = lower(w.address)
     AND lower(coalesce(o.payload->>'couponContractAddress', '')) = lower(ctc.contract_address)
     AND coalesce(o.payload->>'chainTypeId', '') = ctc.chain_type_id
     AND coalesce(o.payload->>'unitPrice', '') = l.unit_price
     AND coalesce((o.payload->>'quantity')::integer, -1) = l.quantity
     AND w.status = 'LIVE'
     AND w.address <> '0x' || repeat('0', 40)
     AND ct.status = 'LIVE'
     AND lower(ctc.contract_address) = lower($5)
     AND (
       (l.seller_kind = 'MERCHANT' AND EXISTS (
         SELECT 1 FROM merchant m WHERE m.id = l.seller_id AND m.status = 'ACTIVE'
       ))
       OR (l.seller_kind = 'CUSTOMER' AND EXISTS (
         SELECT 1 FROM customer c
          WHERE c.id = l.seller_id AND c.status = 'ACTIVE' AND c.disabled_at IS NULL
       ))
     )
     AND NOT EXISTS (
       SELECT 1 FROM operation_step extra
        WHERE extra.operation_id = o.id AND extra.id NOT IN (s1.id, s2.id)
     )
   FOR UPDATE OF o, s1, s2, l
   FOR SHARE OF w, ct, ctc`;

export async function loadListingCreateTarget(
  db: WorkerTransaction,
  operationId: string,
  couponAddress: string,
): Promise<ListingCreateTarget> {
  const rows = await db.query(targetSql, [
    operationId,
    setApprovalStepName,
    listCouponStepName,
    listingCreateKind,
    couponAddress,
  ]);
  if (rows.length !== 1) {
    throw new ListingCreateNotReady();
  }
  return listingCreateTargetSchema.parse(rows[0]);
}

export async function resolveListingPaymentToken(
  target: ListingCreateTarget,
  chain: Pick<MarketplaceChainPort, 'thbAddress' | 'hasCode'>,
): Promise<string> {
  const thb = chain.thbAddress.toLowerCase();
  if (target.payment_kind === 'THB') {
    if (
      target.point_type_id !== null ||
      target.payload_payment_token !== null
    ) {
      throw new ListingCreateNotReady(
        'THB listing must not carry a point payment token.',
      );
    }
    return thb;
  }

  if (
    !target.point_type_id ||
    target.point_type_status !== 'LIVE' ||
    !target.point_token_address ||
    !addressPattern.test(target.point_token_address) ||
    target.point_token_address === '0x' + '0'.repeat(40) ||
    target.point_token_address === thb ||
    target.payload_payment_token !== target.point_token_address
  ) {
    throw new ListingCreateNotReady(
      'Point payment token is missing, not LIVE, or invalid.',
    );
  }

  if (!(await chain.hasCode(target.point_token_address))) {
    throw new ListingCreateNotReady(
      'Point payment token contract is not deployed on-chain.',
    );
  }

  return target.point_token_address;
}

export function prepareListingCreate(
  chain: Pick<
    MarketplaceChainPort,
    | 'couponAddress'
    | 'thbAddress'
    | 'pendingNonce'
    | 'hasCode'
    | 'signSetApprovalForAll'
  >,
): OperationHandler {
  return async (db, job) => {
    if (job.topic !== listingCreateTopic) {
      throw new Error(`Unexpected listing create topic ${job.topic}.`);
    }

    const target = await loadListingCreateTarget(
      db,
      job.operationId,
      chain.couponAddress,
    );
    if (
      target.operation_status !== 'PENDING' ||
      target.step1_status !== 'PENDING' ||
      target.step1_signed ||
      target.step2_status !== 'PENDING' ||
      target.step2_signed
    ) {
      throw new ListingCreateNotReady();
    }

    // Validate payment token up front before signing step 1.
    await resolveListingPaymentToken(target, chain);

    await signSellerStep(
      db,
      {
        stepId: target.step1_id,
        sellerWalletAddress: target.wallet_address,
        walletKeyRef: target.wallet_key_ref,
      },
      chain,
      (nonce, keyRef) =>
        chain.signSetApprovalForAll({
          sellerAddress: target.wallet_address,
          nonce,
          keyRef,
        }),
    );
  };
}
