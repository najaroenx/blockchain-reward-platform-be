import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { PointTypeController } from './point-type.controller';
import { PointTypeService } from './point-type.service';

@Module({
  imports: [AuthModule],
  controllers: [PointTypeController],
  providers: [PointTypeService],
})
export class PointTypeModule {}
