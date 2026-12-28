import { Injectable } from '@nestjs/common';
import {
  IdempotencyKeyEntity,
  MerchantAdminEntity,
  MerchantEntity,
  OperationEntity,
  OperationStepEntity,
  OutboxEntity,
  WalletEntity,
} from '@app/database';
import { DataSource, EntityManager, IsNull, QueryFailedError } from 'typeorm';
import { InvalidAdminSessionException } from '../../auth/application/exceptions/auth.exceptions';
import {
  IdempotencyInProgressException,
  IdempotencyKeyConflictException,
} from '../../idempotency/idempotency.exceptions';
import { IdempotencyService } from '../../idempotency/idempotency.service';
import {
  AdminEmailConflictException,
  MerchantAlreadyBoundException,
  MerchantSignupUnavailableException,
} from '../application/exceptions/merchant.exceptions';
import {
  AuthenticatedAdminSession,
  BindMerchantWrite,
  MerchantRepositoryPort,
  MerchantSignupStore,
  MerchantView,
  OnboardMerchantWrite,
  SavedMerchantSignup,
} from '../application/ports/merchant-repository.port';

const UNIQUE_VIOLATION = '23505';

function isDuplicateAdminEmail(error: unknown): boolean {
  if (!(error instanceof QueryFailedError)) return false;
  const driverError = error.driverError as {
    code?: string;
    constraint?: string;
  };
  return (
    driverError.code === UNIQUE_VIOLATION &&
    driverError.constraint === 'merchant_admin_email_normalized_key'
  );
}

@Injectable()
export class SqlMerchantRepository implements MerchantRepositoryPort {
  constructor(
    private readonly dataSource: DataSource,
    private readonly idempotency: IdempotencyService,
  ) {}

  async withSignupLock<T>(
    scope: string,
    work: (store: MerchantSignupStore) => Promise<T>,
  ): Promise<T> {
    const runner = this.dataSource.createQueryRunner();
    const lockName = `merchant-signup:${scope}`;
    let acquired = false;
    try {
      const [lock] = (await runner.query(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired',
        [lockName],
      )) as { acquired: boolean }[];
      acquired = lock.acquired;
      if (!acquired) {
        throw new IdempotencyInProgressException(
          'A signup for this email is still in progress.',
        );
      }
      return await work({
        findSignup: (key) => this.findSignup(scope, key, runner.manager),
        hasAdminEmail: (email) =>
          runner.manager
            .getRepository(MerchantAdminEntity)
            .existsBy({ emailNormalized: email }),
        onboard: (input) => this.onboard(input, runner.manager),
        findAuthenticatedAdmin: (adminId, sessionId) =>
          this.findAuthenticatedAdmin(adminId, sessionId, runner.manager),
        bindMerchant: (input) => this.bindMerchant(input, runner.manager),
      });
    } catch (error) {
      if (!(error instanceof QueryFailedError)) throw error;
      throw new MerchantSignupUnavailableException(error);
    } finally {
      try {
        if (acquired) {
          await runner.query(
            'SELECT pg_advisory_unlock(hashtextextended($1, 0))',
            [lockName],
          );
        }
      } finally {
        await runner.release();
      }
    }
  }

  private async findAuthenticatedAdmin(
    adminId: string,
    sessionId: string,
    manager: EntityManager,
  ): Promise<AuthenticatedAdminSession | null> {
    const [row] = await manager.query<
      Array<{ id: string; email: string; merchant_id: string | null }>
    >(
      `SELECT a.id, a.email, a.merchant_id
         FROM merchant_admin a
         JOIN auth_session s ON s.merchant_admin_id = a.id
        WHERE a.id = $1
          AND s.id = $2
          AND s.subject_kind = 'MERCHANT_ADMIN'
          AND a.disabled_at IS NULL
          AND s.revoked_at IS NULL
          AND s.expires_at > clock_timestamp()`,
      [adminId, sessionId],
    );
    if (!row) return null;
    return {
      adminId: row.id,
      email: row.email,
      merchantId: row.merchant_id ?? null,
    };
  }

  private async findSignup(
    scope: string,
    key: string,
    manager: EntityManager,
  ): Promise<SavedMerchantSignup | null> {
    const saved = await manager
      .getRepository(IdempotencyKeyEntity)
      .findOneBy({ scope, key });
    return saved ? this.savedSignup(saved, manager) : null;
  }

  private async onboard(
    input: OnboardMerchantWrite,
    connection: EntityManager,
  ): Promise<void> {
    return connection
      .transaction(async (manager) => {
        const existing = await this.idempotency.reserve(
          input.scope,
          input.idempotencyKey,
          input.fingerprint,
          input.idempotencyExpiresAt,
          manager,
        );
        if (existing) {
          throw new IdempotencyInProgressException('Retry the signup request.');
        }

        await this.insertMerchantRows(manager, input);

        await this.idempotency.complete(
          input.scope,
          input.idempotencyKey,
          input.responseStatus,
          input.responseBody,
          manager,
          input.operationId,
        );
      })
      .catch((error: unknown) => {
        if (
          error instanceof IdempotencyInProgressException ||
          error instanceof IdempotencyKeyConflictException
        ) {
          throw error;
        }
        if (isDuplicateAdminEmail(error)) {
          throw new AdminEmailConflictException(
            'That email is already registered.',
          );
        }
        throw new MerchantSignupUnavailableException(error);
      });
  }

  private async bindMerchant(
    input: BindMerchantWrite,
    connection: EntityManager,
  ): Promise<void> {
    return connection
      .transaction(async (manager) => {
        const existing = await this.idempotency.reserve(
          input.scope,
          input.idempotencyKey,
          input.fingerprint,
          input.idempotencyExpiresAt,
          manager,
        );
        if (existing) {
          throw new IdempotencyInProgressException('Retry the signup request.');
        }

        await manager.query(
          "SELECT set_config('app.operation_actor', 'MERCHANT_ADMIN', true)",
        );

        await manager.insert(MerchantEntity, {
          id: input.merchantId,
          name: input.merchantName,
          status: 'PENDING',
          createdAt: input.createdAt,
          activatedAt: null,
        });

        const updated = await manager.getRepository(MerchantAdminEntity).update(
          {
            id: input.adminId,
            merchantId: IsNull(),
            disabledAt: IsNull(),
          },
          { merchantId: input.merchantId },
        );
        if (updated.affected !== 1) {
          const current = await manager
            .getRepository(MerchantAdminEntity)
            .findOne({
              select: { merchantId: true, disabledAt: true },
              where: { id: input.adminId },
            });
          if (!current || current.disabledAt !== null) {
            throw new InvalidAdminSessionException();
          }
          if (current.merchantId !== null) {
            throw new MerchantAlreadyBoundException();
          }
          throw new InvalidAdminSessionException();
        }

        await this.insertProvisioningRows(
          manager,
          input,
          `merchant:${input.merchantId}`,
        );

        await this.idempotency.complete(
          input.scope,
          input.idempotencyKey,
          input.responseStatus,
          input.responseBody,
          manager,
          input.operationId,
        );
      })
      .catch((error: unknown) => {
        if (
          error instanceof IdempotencyInProgressException ||
          error instanceof IdempotencyKeyConflictException ||
          error instanceof InvalidAdminSessionException ||
          error instanceof MerchantAlreadyBoundException
        ) {
          throw error;
        }
        throw new MerchantSignupUnavailableException(error);
      });
  }

  private async savedSignup(
    saved: IdempotencyKeyEntity,
    manager: EntityManager,
  ): Promise<SavedMerchantSignup> {
    const merchantId = saved.responseBody?.merchantId;
    const admin = saved.responseBody?.admin;
    const adminId =
      admin && typeof admin === 'object' && 'adminId' in admin
        ? admin.adminId
        : undefined;
    const row =
      typeof adminId === 'string' && typeof merchantId === 'string'
        ? await manager.getRepository(MerchantAdminEntity).findOne({
            select: { passwordHash: true },
            where: { id: adminId, merchantId },
          })
        : null;
    return {
      fingerprint: saved.fingerprint,
      responseStatus: saved.responseStatus,
      responseBody: saved.responseBody,
      adminPasswordHash: row?.passwordHash ?? null,
    };
  }

  private async insertMerchantRows(
    manager: EntityManager,
    input: OnboardMerchantWrite,
  ): Promise<void> {
    await manager.insert(MerchantEntity, {
      id: input.merchantId,
      name: input.merchantName,
      status: 'PENDING',
      createdAt: input.createdAt,
      activatedAt: null,
    });

    await manager.insert(MerchantAdminEntity, {
      id: input.adminId,
      merchantId: input.merchantId,
      email: input.adminEmail,
      emailNormalized: input.adminEmailNormalized,
      passwordHash: input.adminPasswordHash,
      displayName: input.adminDisplayName,
      disabledAt: null,
      createdAt: input.createdAt,
      lastLoginAt: null,
    });

    await this.insertProvisioningRows(manager, input, input.scope);
  }

  private async insertProvisioningRows(
    manager: EntityManager,
    input: BindMerchantWrite,
    actorScope: string,
  ): Promise<void> {
    await manager.insert(WalletEntity, {
      id: input.walletId,
      address: input.walletAddress,
      keyRef: input.walletKeyRef,
      ownerKind: 'MERCHANT',
      ownerId: input.merchantId,
      createdAt: input.createdAt,
      kmsKeyRef: input.walletKeyRef.startsWith('kms://')
        ? input.walletKeyRef
        : null,
      status: 'REQUESTED',
      liveAt: null,
    });

    const payload = {
      merchantId: input.merchantId,
      walletAddress: input.walletAddress,
    };
    await manager.insert(OperationEntity, {
      id: input.operationId,
      actorScope,
      kind: 'MERCHANT_PROVISION',
      status: 'PENDING',
      subjectId: input.merchantId,
      payload,
      errorNote: null,
      createdAt: input.createdAt,
      finalizedAt: null,
    });

    await manager.insert(OperationStepEntity, [
      {
        id: `${input.operationId}_s1`,
        operationId: input.operationId,
        stepIndex: 1,
        name: 'whitelistMerchant',
        recipientCount: 1,
        signerAddress: null,
        nonce: null,
        rawTx: null,
        txHash: null,
        status: 'PENDING',
        submittedAt: null,
        confirmedAt: null,
        finalizedAt: null,
        mintCount: 1,
      },
      {
        id: `${input.operationId}_s2`,
        operationId: input.operationId,
        stepIndex: 2,
        name: 'setApprovalForAll',
        recipientCount: 1,
        signerAddress: null,
        nonce: null,
        rawTx: null,
        txHash: null,
        status: 'PENDING',
        submittedAt: null,
        confirmedAt: null,
        finalizedAt: null,
        mintCount: 1,
      },
    ]);

    await manager.insert(OutboxEntity, {
      id: input.outboxId,
      operationId: input.operationId,
      topic: 'merchant.provision.v1',
      payload,
      createdAt: input.createdAt,
      sentAt: null,
    });
  }

  async findById(merchantId: string): Promise<MerchantView | null> {
    const merchant = await this.dataSource
      .getRepository(MerchantEntity)
      .findOneBy({ id: merchantId });
    if (!merchant) return null;

    const wallet = await this.dataSource
      .getRepository(WalletEntity)
      .findOneBy({ ownerKind: 'MERCHANT', ownerId: merchantId });

    return {
      merchantId: merchant.id,
      name: merchant.name,
      status: merchant.status,
      createdAt: merchant.createdAt,
      activatedAt: merchant.activatedAt,
      walletAddress: wallet?.address ?? null,
      walletReady: wallet?.status === 'LIVE',
    };
  }
}
