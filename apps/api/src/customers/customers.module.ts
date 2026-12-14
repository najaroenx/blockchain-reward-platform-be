import { Module } from '@nestjs/common';
import { MeController } from './presentation/me.controller';
import { OtpController } from './presentation/otp.controller';

/** Presentation-only for now — see merchants.module.ts for why. */
@Module({
  controllers: [OtpController, MeController],
})
export class CustomersModule {}
