import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IdempotencyKeyEntity } from '@app/database';
import { EntityManager, Repository } from 'typeorm';
import {
  IdempotencyInProgressException,
  IdempotencyKeyConflictException,
} from './idempotency.exceptions';

/**
 * Idempotency-Key store, reusable across features — ported from
 * legacy-python's infrastructure/idempotency.py. `merchants` (FEAT-01) is
 * the first real consumer; its onboarding write must commit the
 * idempotency row atomically with the merchant/wallet/operation rows in
 * one transaction, hence the optional `manager` on both methods — pass the
 * same `EntityManager` the caller's `dataSource.transaction()` handed out,
 * or omit it to run standalone (each call its own implicit transaction).
 */
@Injectable()
export class IdempotencyService {
  constructor(
    @InjectRepository(IdempotencyKeyEntity)
    private readonly repo: Repository<IdempotencyKeyEntity>,
  ) {}

  async reserve(
    scope: string,
    key: string,
    fingerprint: string,
    expiresAt: Date,
    manager?: EntityManager,
  ): Promise<IdempotencyKeyEntity | null> {
    const repo = manager
      ? manager.getRepository(IdempotencyKeyEntity)
      : this.repo;
    const existing = await repo.findOneBy({ scope, key });
    if (!existing) {
      await repo.insert({
        id: randomUUID(),
        scope,
        key,
        fingerprint,
        expiresAt,
        operationId: null,
        responseStatus: null,
        responseBody: null,
      });
      return null;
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
    operationId?: string,
  ): Promise<void> {
    const repo = manager
      ? manager.getRepository(IdempotencyKeyEntity)
      : this.repo;
    const record = await repo.findOneBy({ scope, key });
    if (!record) {
      throw new Error(`no reserved idempotency key for ${scope}:${key}`);
    }
    await repo.update(record.id, { responseStatus, responseBody, operationId });
  }
}
