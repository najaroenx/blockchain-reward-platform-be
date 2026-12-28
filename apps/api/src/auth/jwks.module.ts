import { Module } from '@nestjs/common';
import { AuthModule } from './auth.module';
import { JwksController } from './presentation/jwks.controller';

@Module({
  imports: [AuthModule],
  controllers: [JwksController],
})
export class JwksModule {}
