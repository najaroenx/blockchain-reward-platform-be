import { Module } from '@nestjs/common';
import { CouponTypesController } from './presentation/coupon-types.controller';

/** Presentation-only for now — see merchants.module.ts for why. */
@Module({
  controllers: [CouponTypesController],
})
export class CouponTypesModule {}
