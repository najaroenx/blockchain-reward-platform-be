import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { IdempotencyModule } from '../idempotency/idempotency.module';
import { DepositRepository } from './application/ports/deposit.repository';
import { DepositsUseCase } from './application/use-cases/deposits.use-case';
import { PostgresDepositRepository } from './infrastructure/postgres-deposit.repository';
import { DepositsController } from './presentation/deposits.controller';

@Module({
  imports: [AuthModule, IdempotencyModule],
  controllers: [DepositsController],
  providers: [
    { provide: DepositRepository, useClass: PostgresDepositRepository },
    {
      provide: DepositsUseCase,
      useFactory: (repo: DepositRepository) => new DepositsUseCase(repo),
      inject: [DepositRepository],
    },
  ],
})
export class DepositsModule {}
