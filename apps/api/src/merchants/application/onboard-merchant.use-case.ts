import { randomUUID } from 'node:crypto';
import { InvalidAdminSessionException } from '../../auth/application/exceptions/auth.exceptions';
import {
  idempotencyFingerprint,
  IDEMPOTENCY_TTL_MS,
} from '../../idempotency/idempotency-request';
import {
  AccountDisabledException,
  InvalidMerchantSignupException,
  MerchantWalletUnavailableException,
  MissingIdempotencyKeyException,
} from './exceptions/merchant.exceptions';
import {
  MerchantRepositoryPort,
  MerchantSignupStore,
} from './ports/merchant-repository.port';
import {
  ProvisionedWallet,
  WalletProvisionerPort,
} from './ports/wallet-provisioner.port';
import {
  OnboardMerchantCommand,
  OnboardMerchantOutcome,
} from './dto/onboard-merchant-command.dto';

function recordId(prefix: string): string {
  return prefix + '_' + randomUUID().replaceAll('-', '').slice(0, 12);
}

export function validateMerchantIdempotencyKey(
  key: string | string[] | undefined,
): string {
  if (key === undefined || key === '') {
    throw new MissingIdempotencyKeyException('Idempotency-Key is required.');
  }
  if (
    typeof key !== 'string' ||
    key.length < 8 ||
    key.length > 255 ||
    key.trim() !== key
  ) {
    throw new InvalidMerchantSignupException();
  }
  return key;
}

export class OnboardMerchantUseCase {
  constructor(
    private readonly repository: MerchantRepositoryPort,
    private readonly wallets: WalletProvisionerPort | null,
  ) {}

  async execute(
    command: OnboardMerchantCommand,
  ): Promise<OnboardMerchantOutcome> {
    const key = validateMerchantIdempotencyKey(command.idempotencyKey);
    const name = command.name.normalize('NFC').trim();
    if (!name || name.length > 200) {
      throw new InvalidMerchantSignupException();
    }
    const scope = 'merchant_admin:' + command.adminId;
    return this.repository.withSignupLock(scope, (store) =>
      this.admit(store, command, key, name, scope),
    );
  }

  private async admit(
    store: MerchantSignupStore,
    command: OnboardMerchantCommand,
    key: string,
    name: string,
    scope: string,
  ): Promise<OnboardMerchantOutcome> {
    const fingerprint = idempotencyFingerprint({ name });
    const lookup = await store.inspectAdminSession(
      command.adminId,
      command.sessionId,
    );
    if (lookup.status === 'DISABLED') {
      throw new AccountDisabledException();
    }
    if (lookup.status !== 'LIVE') {
      throw new InvalidAdminSessionException();
    }

    // Reserve KMS key outside any DB transaction, skipping KMS when a prior
    // idempotency record exists or the admin already owns a merchant so retries
    // replay 201 inside Step 10 without leaking keys.
    const prior = await store.findSignup(key);
    const provisioned =
      !prior && lookup.merchantId === null
        ? await this.provisionWallet(scope, key)
        : null;

    const merchantId = recordId('mch');
    const operationId = recordId('op');
    const createdAt = new Date();
    const responseBody: Record<string, unknown> | null = provisioned
      ? {
          merchantId,
          name,
          status: 'PENDING',
          createdAt: createdAt.toISOString(),
          admin: { adminId: lookup.adminId },
          wallet: { address: provisioned.address, ready: false },
          provisioning: { operationId, status: 'PENDING' },
        }
      : null;

    return store.admitMerchant({
      scope,
      idempotencyKey: key,
      fingerprint,
      idempotencyExpiresAt: new Date(createdAt.getTime() + IDEMPOTENCY_TTL_MS),
      merchantId,
      merchantName: name,
      createdAt,
      adminId: lookup.adminId,
      wallet: provisioned
        ? {
            id: recordId('wal'),
            address: provisioned.address,
            keyRef: provisioned.keyRef,
          }
        : null,
      operationId,
      outboxId: recordId('obx'),
      responseStatus: 201,
      responseBody,
    });
  }

  private async provisionWallet(
    scope: string,
    key: string,
  ): Promise<ProvisionedWallet> {
    if (!this.wallets) throw new MerchantWalletUnavailableException();
    const requestRef = idempotencyFingerprint([scope, key]).slice(2);
    const wallet = await this.wallets
      .createWallet(requestRef)
      .catch((error: unknown) => {
        throw new MerchantWalletUnavailableException(error);
      });
    if (
      !/^0x[0-9a-f]{40}$/.test(wallet.address) ||
      wallet.address === '0x' + '0'.repeat(40) ||
      !/^(?:kms|mock-kms):\/\/[A-Za-z0-9][A-Za-z0-9._:/-]{0,511}$/.test(
        wallet.keyRef,
      )
    ) {
      throw new MerchantWalletUnavailableException();
    }
    return wallet;
  }
}
