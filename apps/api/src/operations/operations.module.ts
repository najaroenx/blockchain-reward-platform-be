import { Module } from '@nestjs/common';
import { OperationsController } from './presentation/operations.controller';

/**
 * Presentation-only for now — see merchants.module.ts for why. Shared
 * across every feature that tracks async on-chain work via the
 * `operation`/`operation_step` tables, not just merchant onboarding.
 */
@Module({
  controllers: [OperationsController],
})
export class OperationsModule {}
