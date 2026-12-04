import { Injectable } from '@nestjs/common';
import {
  MerchantEntity,
  MerchantAdminEntity,
  OperationEntity,
  OperationStepEntity,
  OutboxEntity,
  WalletEntity,
} from '@app/database';
import { DataSource, EntityManager, QueryFailedError } from 'typeorm';
import { IdempotencyService } from '../../idempotency/idempotency.service';
import { AdminEmailConflictException } from '../application/exceptions/merchant.exceptions';
import {
  MerchantRepositoryPort,
  MerchantView,
  OnboardMerchantResult,
  OnboardMerchantWrite,
} from '../application/ports/merchant-repository.port';

const UNIQUE_VIOLATION = '23505';

function isUniqueViolation(error: unknown): boolean {
  if (!(error instanceof QueryFailedError)) return false;
  const driverError = error.driverError as { code?: string } | undefined;
  return driverError?.code === UNIQUE_VIOLATION;
}

/**
 * Implements the FEAT-01 "ADMIT" step as one transaction — idempotency row,
 * merchant, merchant_admin, wallet, operation, both operation_step rows and
 * outbox all commit together or not at all (merchants/IMPLEMENTATION_PLAN.md
 * Phase 1.2.6). `merchant`/`wallet`/`operation`/`operation_step`/`outbox`
 * had no @Entity until this feature claimed them (same situation
 * auth/infrastructure/sql-admin-account-reader.ts describes for `merchant`
 * before this).
 */
@Injectable()
export class SqlMerchantRepository implements MerchantRepositoryPort {
  constructor(
    private readonly dataSource: DataSource,
    private readonly idempotency: IdempotencyService,
  ) {}

  async onboard(input: OnboardMerchantWrite): Promise<OnboardMerchantResult> {
    return this.dataSource.transaction(async (manager) => {
      const existing = await this.idempotency.reserve(
        input.scope,
        input.idempotencyKey,
        input.fingerprint,
        input.idempotencyExpiresAt,
        manager,
      );
      if (existing) {
        return {
          replay: true,
          responseStatus: existing.responseStatus as number,
          responseBody: existing.responseBody as Record<string, unknown>,
        };
      }

      await this.insertMerchantRows(manager, input);

      await this.idempotency.complete(
        input.scope,
        input.idempotencyKey,
        input.responseStatus,
        input.responseBody,
        manager,
      );

      return {
        replay: false,
        responseStatus: input.responseStatus,
        responseBody: input.responseBody,
      };
    });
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

    try {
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
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AdminEmailConflictException(input.adminEmailNormalized);
      }
      throw error;
    }

    await manager.insert(WalletEntity, {
      id: input.walletId,
      address: input.walletAddress,
      keyRef: input.walletKeyRef,
      ownerKind: 'MERCHANT',
      ownerId: input.merchantId,
      createdAt: input.createdAt,
      kmsKeyRef: null,
      status: 'REQUESTED',
      liveAt: null,
    });

    await manager.insert(OperationEntity, {
      id: input.operationId,
      actorScope: input.scope,
      kind: 'MERCHANT_PROVISION',
      status: 'PENDING',
      subjectId: input.merchantId,
      payload: {},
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
      payload: {},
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
