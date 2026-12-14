import { Module } from '@nestjs/common';
import { PointTypesController } from './presentation/point-types.controller';

/** Presentation-only for now — see merchants.module.ts for why. */
@Module({
  controllers: [PointTypesController],
})
export class PointTypesModule {}
