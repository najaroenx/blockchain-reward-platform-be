import { Module } from '@nestjs/common';
import { Argon2PasswordHasher } from '../auth/infrastructure/hashing/argon2-password-hasher';
import {
  IdempotencyInProgressException,
  IdempotencyKeyConflictException,
} from '../idempotency/idempotency.exceptions';
import { IdempotencyModule } from '../idempotency/idempotency.module';
import { registerException } from '../common/http/exception-registry';
import { GetMerchantUseCase } from './application/get-merchant.use-case';
import {
  AdminEmailConflictException,
  MerchantNotFoundException,
  MissingIdempotencyKeyException,
} from './application/exceptions/merchant.exceptions';
import { OnboardMerchantUseCase } from './application/onboard-merchant.use-case';
import { LocalWalletProvisioner } from './infrastructure/local-wallet-provisioner';
import { SqlMerchantRepository } from './infrastructure/sql-merchant-repository';
import { MerchantsController } from './presentation/merchants.controller';

registerException(
  MissingIdempotencyKeyException,
  400,
  'idempotency_key_required',
);
registerException(AdminEmailConflictException, 409, 'admin_email_conflict');
registerException(MerchantNotFoundException, 404, 'merchant_not_found');
registerException(
  IdempotencyKeyConflictException,
  409,
  'idempotency_key_conflict',
);
registerException(
  IdempotencyInProgressException,
  409,
  'idempotency_in_progress',
);

/**
 * `domain`/`application` stay framework-free (OnboardMerchantUseCase,
 * GetMerchantUseCase) — this module only wires their port implementations.
 * Real on-chain provisioning (Phase 2 in IMPLEMENTATION_PLAN.md) is not
 * built yet; `LocalWalletProvisioner` is a dev/test-only stand-in.
 */
@Module({
  imports: [IdempotencyModule],
  controllers: [MerchantsController],
  providers: [
    SqlMerchantRepository,
    LocalWalletProvisioner,
    Argon2PasswordHasher,
    {
      provide: OnboardMerchantUseCase,
      useFactory: (
        repository: SqlMerchantRepository,
        wallets: LocalWalletProvisioner,
        hasher: Argon2PasswordHasher,
      ) => new OnboardMerchantUseCase(repository, wallets, hasher),
      inject: [
        SqlMerchantRepository,
        LocalWalletProvisioner,
        Argon2PasswordHasher,
      ],
    },
    {
      provide: GetMerchantUseCase,
      useFactory: (repository: SqlMerchantRepository) =>
        new GetMerchantUseCase(repository),
      inject: [SqlMerchantRepository],
    },
  ],
})
export class MerchantsModule {}
