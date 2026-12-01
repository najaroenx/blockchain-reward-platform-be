import { Module } from '@nestjs/common';
import { PointTransfersController } from './presentation/point-transfers.controller';

/** Presentation-only for now — see merchants.module.ts for why. */
@Module({
  controllers: [PointTransfersController],
})
export class PointTransfersModule {}
