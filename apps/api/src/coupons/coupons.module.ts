import { Module } from '@nestjs/common';
import { ConfigService } from '@app/config';
import { AuthModule } from '../auth/auth.module';
import { BearerAuthGuard } from '../auth/presentation/guards/bearer-auth.guard';
import { RedeemAdmissionRepository } from './application/ports/redeem-admission.repository';
import { AdmitRedemptionUseCase } from './application/use-cases/admit-redemption.use-case';
import { PostgresRedeemAdmissionRepository } from './infrastructure/postgres-redeem-admission.repository';
import { RedeemCouponController } from './presentation/redeem-coupon.controller';

@Module({
  imports: [AuthModule],
  controllers: [RedeemCouponController],
  providers: [
    BearerAuthGuard,
    {
      provide: RedeemAdmissionRepository,
      useClass: PostgresRedeemAdmissionRepository,
    },
    {
      provide: AdmitRedemptionUseCase,
      useFactory: (
        repository: RedeemAdmissionRepository,
        config: ConfigService,
      ) =>
        new AdmitRedemptionUseCase(repository, config.couponRedeemDeployment),
      inject: [RedeemAdmissionRepository, ConfigService],
    },
  ],
})
export class CouponsModule {}
