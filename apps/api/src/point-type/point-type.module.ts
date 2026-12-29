import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { PointTypeQueryController } from './point-type-query.controller';
import { PointTypeController } from './point-type.controller';
import { PointTypeService } from './point-type.service';

@Module({
  imports: [AuthModule],
  controllers: [PointTypeController, PointTypeQueryController],
  providers: [PointTypeService],
})
export class PointTypeModule {}
