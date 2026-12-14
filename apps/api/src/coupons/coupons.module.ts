import { Module } from '@nestjs/common';
import { RedeemCouponController } from './presentation/redeem-coupon.controller';

/**
 * domain/application/infrastructure are still empty .gitkeep skeletons —
 * only presentation has a (mocked) route so far, for FEAT-11 redeemCoupon.
 * See redeem-coupon.controller.ts for the real on-chain shape this still
 * needs to be reconciled with before wiring anything real.
 */
@Module({
  controllers: [RedeemCouponController],
})
export class CouponsModule {}
