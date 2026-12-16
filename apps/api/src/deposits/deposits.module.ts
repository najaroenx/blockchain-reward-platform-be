import { Module } from '@nestjs/common';
import { ConfigService } from '@app/config';
import { AuthModule } from '../auth/auth.module';
import { BearerAuthGuard } from '../auth/presentation/guards/bearer-auth.guard';
import { DepositPayments } from './application/ports/deposit-payments.port';
import { DepositRepository } from './application/ports/deposit.repository';
import { DepositsUseCase } from './application/use-cases/deposits.use-case';
import { MockDepositPayments } from './infrastructure/mock-deposit-payments';
import { PostgresDepositRepository } from './infrastructure/postgres-deposit.repository';
import { DepositsController } from './presentation/deposits.controller';
import { PspWebhookController } from './presentation/psp-webhook.controller';

@Module({
  imports: [AuthModule],
  controllers: [DepositsController, PspWebhookController],
  providers: [
    BearerAuthGuard,
    { provide: DepositRepository, useClass: PostgresDepositRepository },
    {
      provide: DepositPayments,
      useFactory: (config: ConfigService) =>
        config.mockDepositPaymentsEnabled ? new MockDepositPayments() : null,
      inject: [ConfigService],
    },
    {
      provide: DepositsUseCase,
      useFactory: (
        repository: DepositRepository,
        payments: DepositPayments | null,
        config: ConfigService,
      ) => new DepositsUseCase(repository, payments, config.depositLimits),
      inject: [DepositRepository, DepositPayments, ConfigService],
    },
  ],
})
export class DepositsModule {}
