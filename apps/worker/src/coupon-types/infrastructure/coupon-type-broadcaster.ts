import { SignedStepBroadcaster } from '../../infrastructure/signed-step-broadcaster';
import { CouponTypeChain } from '../application/coupon-type-chain.port';
import { couponTypeCreateKind } from './prepare-coupon-type.handler';

export class CouponTypeBroadcaster extends SignedStepBroadcaster {
  constructor(databaseUrl: string, chain: CouponTypeChain & { close(): void }) {
    super(databaseUrl, chain, {
      kind: couponTypeCreateKind,
      stepName: 'createCouponType',
      signerAddress: chain.ownerAddress,
      logPrefix: 'coupon_type',
    });
  }
}
