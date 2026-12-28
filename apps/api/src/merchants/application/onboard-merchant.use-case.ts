import { randomUUID } from 'node:crypto';
import { InvalidAdminSessionException } from '../../auth/application/exceptions/auth.exceptions';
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
  MerchantAlreadyBoundException,
  MerchantSignupUnavailableException,
  MerchantWalletUnavailableException,
  MissingIdempotencyKeyException,
} from './exceptions/merchant.exceptions';
import {
  BindMerchantWrite,
  MerchantRepositoryPort,
  MerchantSignupStore,
  OnboardMerchantWrite,
  SavedMerchantSignup,
} from './ports/merchant-repository.port';
import { PasswordHasherPort } from './ports/password-hasher.port';
import {
  ProvisionedWallet,
  WalletProvisionerPort,
} from './ports/wallet-provisioner.port';
import {
  BindMerchantCommand,
  OnboardMerchantCommand,
  OnboardMerchantOutcome,
} from './dto/onboard-merchant-command.dto';

function recordId(prefix: string): string {
  return prefix + '_' + randomUUID().replaceAll('-', '').slice(0, 12);
}

function validateIdempotencyKey(key: string | undefined): string {
  if (!key) {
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
    private readonly hasher: PasswordHasherPort,
  ) {}

  async execute(
    command: OnboardMerchantCommand,
  ): Promise<OnboardMerchantOutcome> {
    const key = validateIdempotencyKey(command.idempotencyKey);

    const emailNormalized = normalizeEmail(command.admin.email);
    const scope = anonScopeForEmail(emailNormalized);
    return this.repository.withSignupLock(scope, (store) =>
      this.admit(store, command, key, emailNormalized, scope),
    );
  }

  async bindAuthenticated(
    command: BindMerchantCommand,
  ): Promise<OnboardMerchantOutcome> {
    const key = validateIdempotencyKey(command.idempotencyKey);
    const name = command.name.normalize('NFC').trim();
    if (!name || name.length > 120) {
      throw new InvalidMerchantSignupException();
    }
    const scope = 'merchant_admin:' + command.adminId;
    return this.repository.withSignupLock(scope, (store) =>
      this.admitAuthenticated(store, command, key, name, scope),
    );
  }

  private async admitAuthenticated(
    store: MerchantSignupStore,
    command: BindMerchantCommand,
    key: string,
    name: string,
    scope: string,
  ): Promise<OnboardMerchantOutcome> {
    const fingerprint = idempotencyFingerprint({ name });
    const admin = await store.findAuthenticatedAdmin(
      command.adminId,
      command.sessionId,
    );
    if (!admin) {
      throw new InvalidAdminSessionException();
    }

    const saved = await store.findSignup(key);
    if (saved) {
      return this.replayAuthenticated(saved, fingerprint);
    }

    if (admin.merchantId !== null) {
      throw new MerchantAlreadyBoundException();
    }

    const wallet = await this.provisionWallet(scope, key);
    const merchantId = recordId('mch');
    const operationId = recordId('op');
    const createdAt = new Date();
    const body: Record<string, unknown> = {
      merchantId,
      name,
      status: 'PENDING',
      createdAt: createdAt.toISOString(),
      admin: { adminId: admin.adminId, email: admin.email },
      wallet: { address: wallet.address },
      provisioning: { operationId, status: 'PENDING' },
    };

    const write: BindMerchantWrite = {
      scope,
      idempotencyKey: key,
      fingerprint,
      idempotencyExpiresAt: new Date(createdAt.getTime() + IDEMPOTENCY_TTL_MS),
      merchantId,
      merchantName: name,
      createdAt,
      adminId: admin.adminId,
      walletId: recordId('wal'),
      walletAddress: wallet.address,
      walletKeyRef: wallet.keyRef,
      operationId,
      outboxId: recordId('obx'),
      responseStatus: 201,
      responseBody: body,
    };

    await store.bindMerchant(write);
    return { httpStatus: write.responseStatus, body };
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
    const wallet = await this.provisionWallet(scope, key);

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

  private replayAuthenticated(
    saved: SavedMerchantSignup,
    fingerprint: string,
  ): OnboardMerchantOutcome {
    if (saved.fingerprint !== fingerprint) {
      throw new IdempotencyKeyConflictException(
        'Idempotency-Key was used with different registration data.',
      );
    }
    if (saved.responseStatus === null || saved.responseBody === null) {
      throw new IdempotencyInProgressException(
        'This request is still in progress.',
      );
    }
    if (saved.responseStatus !== 201) {
      throw new MerchantSignupUnavailableException();
    }
    return { httpStatus: saved.responseStatus, body: saved.responseBody };
  }

  private async replay(
    saved: SavedMerchantSignup,
    fingerprint: string,
    command: OnboardMerchantCommand,
  ): Promise<OnboardMerchantOutcome> {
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
