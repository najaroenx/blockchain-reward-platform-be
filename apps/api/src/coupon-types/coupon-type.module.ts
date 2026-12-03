import { Module } from '@nestjs/common';
import {
  TOKEN_VERIFIER,
  TokenVerifierPort,
} from '../auth/application/ports/token-verifier.port';
import { AuthModule } from '../auth/auth.module';
import {
  COUPON_TOKEN_VERIFIER,
  configureCouponTokenVerifier,
  CouponMerchantGuard,
} from './coupon-type.auth';
import { CouponTypeController } from './coupon-type.controller';
import { CouponTypeRepository, CouponTypeService } from './coupon-type.service';
import { PostgresCouponTypeRepository } from './postgres-coupon-type.repository';

@Module({
  imports: [AuthModule],
  controllers: [CouponTypeController],
  providers: [
    CouponTypeService,
    CouponMerchantGuard,
    { provide: CouponTypeRepository, useClass: PostgresCouponTypeRepository },
    {
      provide: COUPON_TOKEN_VERIFIER,
      useFactory: (authVerifier: TokenVerifierPort) =>
        configureCouponTokenVerifier(process.env, authVerifier),
      inject: [TOKEN_VERIFIER],
    },
  ],
})
export class CouponTypeModule {}
