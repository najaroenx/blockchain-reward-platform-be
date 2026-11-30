import { Module } from '@nestjs/common';
import { ApiController } from './api.controller';
import { ApiService } from './api.service';
import { CouponTypeModule } from './coupon-types/coupon-type.module';

@Module({
  imports: [CouponTypeModule],
  controllers: [ApiController],
  providers: [ApiService],
})
export class ApiModule {}
