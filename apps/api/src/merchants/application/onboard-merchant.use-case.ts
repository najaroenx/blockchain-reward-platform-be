import { randomUUID } from 'node:crypto';
import {
  IdempotencyInProgressException,
  IdempotencyKeyConflictException,
} from '../../idempotency/idempotency.exceptions';
import { anonScopeForEmail } from '../../idempotency/idempotency-scope';
import {
  idempotencyFingerprint,
  IDEMPOTENCY_TTL_MS,
} from '../../idempotency/idempotency-request';
import { normalizeEmail } from '../domain/merchant';
import {
  AdminEmailConflictException,
  InvalidMerchantSignupException,
  MerchantSignupUnavailableException,
  MerchantWalletUnavailableException,
  MissingIdempotencyKeyException,
} from './exceptions/merchant.exceptions';
import {
  MerchantRepositoryPort,
  MerchantSignupStore,
  OnboardMerchantWrite,
  SavedMerchantSignup,
} from './ports/merchant-repository.port';
import { PasswordHasherPort } from './ports/password-hasher.port';
import { WalletProvisionerPort } from './ports/wallet-provisioner.port';
import {
  OnboardMerchantCommand,
  OnboardMerchantOutcome,
} from './dto/onboard-merchant-command.dto';

function recordId(prefix: string): string {
  return prefix + '_' + randomUUID().replaceAll('-', '').slice(0, 12);
}

export class OnboardMerchantUseCase {
  constructor(
    private readonly repository: MerchantRepositoryPort,
    private readonly wallets: WalletProvisionerPort | null,
    private readonly hasher: PasswordHasherPort,
  ) {}

  async execute(
    command: OnboardMerchantCommand,
  ): Promise<OnboardMerchantOutcome> {
    const key = command.idempotencyKey;
    if (!key)
      throw new MissingIdempotencyKeyException('Idempotency-Key is required.');
    if (
      typeof key !== 'string' ||
      key.length < 8 ||
      key.length > 255 ||
      key.trim() !== key
    ) {
      throw new InvalidMerchantSignupException();
    }

    const emailNormalized = normalizeEmail(command.admin.email);
    const scope = anonScopeForEmail(emailNormalized);
    return this.repository.withSignupLock(scope, (store) =>
      this.admit(store, command, key, emailNormalized, scope),
    );
  }

  private async admit(
    store: MerchantSignupStore,
    command: OnboardMerchantCommand,
    key: string,
    emailNormalized: string,
    scope: string,
  ): Promise<OnboardMerchantOutcome> {
    const fingerprint = idempotencyFingerprint({
      name: command.name,
      email: emailNormalized,
      displayName: command.admin.displayName,
    });

    const saved = await store.findSignup(key);
    if (saved) return this.replay(saved, fingerprint, command);

    if (await store.hasAdminEmail(emailNormalized)) {
      throw new AdminEmailConflictException(
        'That email is already registered.',
      );
    }

    if (!this.wallets) throw new MerchantWalletUnavailableException();
    const passwordHash = await this.hasher.hash(command.admin.password);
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

    const merchantId = recordId('mch');
    const adminId = recordId('adm');
    const operationId = recordId('op');
    const createdAt = new Date();
    const body: Record<string, unknown> = {
      merchantId,
      name: command.name,
      status: 'PENDING',
      createdAt: createdAt.toISOString(),
      admin: { adminId, email: command.admin.email },
      wallet: { address: wallet.address },
      provisioning: { operationId, status: 'PENDING' },
    };

    const write: OnboardMerchantWrite = {
      scope,
      idempotencyKey: key,
      fingerprint,
      idempotencyExpiresAt: new Date(createdAt.getTime() + IDEMPOTENCY_TTL_MS),
      merchantId,
      merchantName: command.name,
      createdAt,
      adminId,
      adminEmail: command.admin.email,
      adminEmailNormalized: emailNormalized,
      adminPasswordHash: passwordHash,
      adminDisplayName: command.admin.displayName,
      walletId: recordId('wal'),
      walletAddress: wallet.address,
      walletKeyRef: wallet.keyRef,
      operationId,
      outboxId: recordId('obx'),
      responseStatus: 201,
      responseBody: body,
    };

    await store.onboard(write);
    return { httpStatus: write.responseStatus, body };
  }

  private async replay(
    saved: SavedMerchantSignup,
    fingerprint: string,
    command: OnboardMerchantCommand,
  ): Promise<OnboardMerchantOutcome> {
    // Existing NestJS rows used the fingerprint of the entire request body.
    if (
      saved.fingerprint !== fingerprint &&
      saved.fingerprint !==
        idempotencyFingerprint({ name: command.name, admin: command.admin })
    ) {
      throw new IdempotencyKeyConflictException(
        'Idempotency-Key was used with different registration data.',
      );
    }
    if (saved.responseStatus === null || saved.responseBody === null) {
      throw new IdempotencyInProgressException(
        'This request is still in progress.',
      );
    }
    if (saved.responseStatus !== 201 || !saved.adminPasswordHash) {
      throw new MerchantSignupUnavailableException();
    }
    if (
      !(await this.hasher.verify(
        saved.adminPasswordHash,
        command.admin.password,
      ))
    ) {
      throw new IdempotencyKeyConflictException(
        'Idempotency-Key was used with different registration data.',
      );
    }
    return { httpStatus: saved.responseStatus, body: saved.responseBody };
  }
}
