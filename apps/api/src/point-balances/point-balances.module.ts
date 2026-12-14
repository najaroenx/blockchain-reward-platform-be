import { Module } from '@nestjs/common';
import { PointBalancesController } from './presentation/point-balances.controller';

/** Presentation-only for now — see merchants.module.ts for why. */
@Module({
  controllers: [PointBalancesController],
})
export class PointBalancesModule {}
