import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IdempotencyKeyEntity } from '@app/database';
import { Repository } from 'typeorm';
import {
  IdempotencyInProgressException,
  IdempotencyKeyConflictException,
} from './idempotency.exceptions';

/**
 * Idempotency-Key store, reusable across features — ported from
 * legacy-python's infrastructure/idempotency.py. No feature consumes this
 * yet (coupons is still a skeleton); when one gets its first write use
 * case, that feature should depend on this service directly the same way
 * ListingsModule/AuthModule depend on their own infra.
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
  ): Promise<IdempotencyKeyEntity | null> {
    const existing = await this.repo.findOneBy({ scope, key });
    if (!existing) {
      await this.repo.insert({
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
  ): Promise<void> {
    const record = await this.repo.findOneBy({ scope, key });
    if (!record) {
      throw new Error(`no reserved idempotency key for ${scope}:${key}`);
    }
    await this.repo.update(record.id, { responseStatus, responseBody });
  }
}
