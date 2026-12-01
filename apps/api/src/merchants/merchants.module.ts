import { Module } from '@nestjs/common';
import { MerchantsController } from './presentation/merchants.controller';

/**
 * Presentation-only for now — route names and mocked request/response
 * shapes from the FEAT-01 dev pack. domain/application/infrastructure are
 * empty on purpose (see their .gitkeep) until the on-chain provisioning
 * design questions raised in conversation are resolved.
 */
@Module({
  controllers: [MerchantsController],
})
export class MerchantsModule {}
