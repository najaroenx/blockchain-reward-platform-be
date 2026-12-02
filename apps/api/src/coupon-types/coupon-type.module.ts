import { Module } from '@nestjs/common';
import {
  COUPON_TOKEN_VERIFIER,
  configureCouponTokenVerifier,
  CouponMerchantGuard,
} from './coupon-type.auth';
import { CouponTypeController } from './coupon-type.controller';
import { CouponTypeRepository, CouponTypeService } from './coupon-type.service';
import { PostgresCouponTypeRepository } from './postgres-coupon-type.repository';

@Module({
  controllers: [CouponTypeController],
  providers: [
    CouponTypeService,
    CouponMerchantGuard,
    { provide: CouponTypeRepository, useClass: PostgresCouponTypeRepository },
    {
      provide: COUPON_TOKEN_VERIFIER,
      useFactory: () => configureCouponTokenVerifier(process.env),
    },
  ],
})
export class CouponTypeModule {}
