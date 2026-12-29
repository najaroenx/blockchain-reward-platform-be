import { Module } from '@nestjs/common';
import { KMSClient } from '@aws-sdk/client-kms';
import { ConfigService } from '@app/config';
import { AuthModule } from '../auth/auth.module';
import {
  IdempotencyInProgressException,
  IdempotencyKeyConflictException,
} from '../idempotency/idempotency.exceptions';
import { IdempotencyModule } from '../idempotency/idempotency.module';
import { registerException } from '../common/http/exception-registry';
import { GetMerchantUseCase } from './application/get-merchant.use-case';
import {
  AccountDisabledException,
  InvalidMerchantSignupException,
  MerchantAlreadyBoundException,
  MerchantNotFoundException,
  MerchantSignupUnavailableException,
  MerchantWalletUnavailableException,
  MissingIdempotencyKeyException,
} from './application/exceptions/merchant.exceptions';
import { OnboardMerchantUseCase } from './application/onboard-merchant.use-case';
import { WalletProvisionerPort } from './application/ports/wallet-provisioner.port';
import { KmsWalletProvisioner } from './infrastructure/kms-wallet-provisioner';
import { LocalWalletProvisioner } from './infrastructure/local-wallet-provisioner';
import { SqlMerchantRepository } from './infrastructure/sql-merchant-repository';
import {
  MerchantBearerAuthGuard,
  MerchantsController,
} from './presentation/merchants.controller';
import { MerchantSignupRateLimit } from './presentation/merchant-signup-rate-limit';

const walletProvisioner = Symbol('MERCHANT_WALLET_PROVISIONER');

registerException(
  MissingIdempotencyKeyException,
  400,
  'IDEMPOTENCY_KEY_REQUIRED',
);
registerException(InvalidMerchantSignupException, 400, 'VALIDATION_FAILED');
registerException(AccountDisabledException, 403, 'ACCOUNT_DISABLED');
registerException(
  MerchantAlreadyBoundException,
  409,
  'ADMIN_ALREADY_HAS_MERCHANT',
);
registerException(MerchantNotFoundException, 404, 'MERCHANT_NOT_FOUND');
registerException(
  MerchantSignupUnavailableException,
  503,
  'SIGNUP_UNAVAILABLE',
);
registerException(
  MerchantWalletUnavailableException,
  503,
  'WALLET_UNAVAILABLE',
);
registerException(
  IdempotencyKeyConflictException,
  409,
  'IDEMPOTENCY_KEY_REUSED',
);
registerException(
  IdempotencyInProgressException,
  409,
  'IDEMPOTENCY_KEY_IN_PROGRESS',
);

@Module({
  imports: [AuthModule, IdempotencyModule],
  controllers: [MerchantsController],
  providers: [
    SqlMerchantRepository,
    MerchantSignupRateLimit,
    MerchantBearerAuthGuard,
    {
      provide: walletProvisioner,
      useFactory: (config: ConfigService): WalletProvisionerPort | null => {
        const region = config.merchantWalletKmsRegion;
        if (region)
          return new KmsWalletProvisioner(
            new KMSClient({ region, maxAttempts: 1 }),
          );
        return config.environment === 'production'
          ? null
          : new LocalWalletProvisioner();
      },
      inject: [ConfigService],
    },
    {
      provide: OnboardMerchantUseCase,
      useFactory: (
        repository: SqlMerchantRepository,
        wallets: WalletProvisionerPort | null,
      ) => new OnboardMerchantUseCase(repository, wallets),
      inject: [SqlMerchantRepository, walletProvisioner],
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
