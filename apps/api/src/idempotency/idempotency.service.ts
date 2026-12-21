import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IdempotencyKeyEntity } from '@app/database';
import { EntityManager, Repository } from 'typeorm';
import { HashPrefix, recordId } from '../common/hash.util';
import {
  IdempotencyInProgressException,
  IdempotencyKeyConflictException,
} from './idempotency.exceptions';

export interface IdempotentTransactionRequest {
  readonly scope: string;
  readonly key: string;
  readonly fingerprint: string;
  readonly expiresAt: Date;
  readonly authorize?: (manager: EntityManager) => Promise<void>;
}

export interface IdempotentWriteResponse {
  readonly responseStatus: number;
  readonly responseBody: Record<string, unknown>;
  readonly operationId?: string | null;
  readonly depositId?: string;
}

export interface IdempotentExecutionResult {
  readonly replay: boolean;
  readonly responseStatus: number;
  readonly responseBody: Record<string, unknown>;
}

/**
 * Idempotency-Key store, reusable across features — ported from
 * legacy-python's infrastructure/idempotency.py. `merchants` (FEAT-01) is
 * the first real consumer; its onboarding write must commit the
 * idempotency row atomically with the merchant/wallet/operation rows in
 * one transaction, hence `execute(...)` as well as the optional `manager`
 * on `reserve` and `complete`.
 */
@Injectable()
export class IdempotencyService {
  constructor(
    @InjectRepository(IdempotencyKeyEntity)
    private readonly repo: Repository<IdempotencyKeyEntity>,
  ) {}

  /**
   * Opens one DB transaction that reserves `(scope, key)`, replays the saved
   * response if already completed, or runs `work(manager)` and records its
   * response atomically before committing.
   */
  async execute(
    request: IdempotentTransactionRequest,
    work: (manager: EntityManager) => Promise<IdempotentWriteResponse>,
  ): Promise<IdempotentExecutionResult> {
    return this.repo.manager.transaction(async (manager) => {
      if (request.authorize) {
        await request.authorize(manager);
      }

      const existing = await this.reserve(
        request.scope,
        request.key,
        request.fingerprint,
        request.expiresAt,
        manager,
      );
      if (existing) {
        return {
          replay: true,
          responseStatus: existing.responseStatus as number,
          responseBody: existing.responseBody as Record<string, unknown>,
        };
      }

      const written = await work(manager);

      await this.complete(
        request.scope,
        request.key,
        written.responseStatus,
        written.responseBody,
        manager,
        written.operationId,
        written.depositId,
      );

      return {
        replay: false,
        responseStatus: written.responseStatus,
        responseBody: written.responseBody,
      };
    });
  }

  async reserve(
    scope: string,
    key: string,
    fingerprint: string,
    expiresAt: Date,
    manager?: EntityManager,
  ): Promise<IdempotencyKeyEntity | null> {
    const entityManager = manager ?? this.repo.manager;
    const inserted = await entityManager.query<Array<{ id: string }>>(
      `INSERT INTO idempotency_key (id, scope, key, fingerprint, expires_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (scope, key) DO NOTHING
       RETURNING id`,
      [recordId(HashPrefix.IK), scope, key, fingerprint, expiresAt],
    );
    if (inserted.length > 0) {
      return null;
    }

    const repo = manager
      ? manager.getRepository(IdempotencyKeyEntity)
      : this.repo;
    const existing = await repo.findOneBy({ scope, key });
    if (!existing) {
      throw new IdempotencyInProgressException(`${scope}:${key}`);
    }
    if (existing.fingerprint !== fingerprint) {
      throw new IdempotencyKeyConflictException(`${scope}:${key}`);
    }
    if (existing.responseStatus === null) {
      throw new IdempotencyInProgressException(`${scope}:${key}`);
    }
    return existing;
  }

  async complete(
    scope: string,
    key: string,
    responseStatus: number,
    responseBody: Record<string, unknown>,
    manager?: EntityManager,
    operationId?: string | null,
    depositId?: string,
  ): Promise<void> {
    const repo = manager
      ? manager.getRepository(IdempotencyKeyEntity)
      : this.repo;
    const record = await repo.findOneBy({ scope, key });
    if (!record) {
      throw new Error(`no reserved idempotency key for ${scope}:${key}`);
    }
    await repo.update(record.id, {
      responseStatus,
      responseBody,
      ...(depositId !== undefined ? { depositId } : {}),
      ...(operationId !== undefined ? { operationId } : {}),
    });
  }
}
