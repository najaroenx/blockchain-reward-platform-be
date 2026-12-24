import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  ConfigService,
  DEFAULT_LOGIN_IP_LIMIT,
  DEFAULT_LOGIN_IP_WINDOW_SECONDS,
} from '@app/config';
import { LoginAttemptEntity, LoginLockoutEntity } from '@app/database';
import { EntityManager, MoreThan, Repository } from 'typeorm';
import {
  AccountLockedException,
  InvalidCredentialsException,
  LoginRateLimitedException,
} from '../application/exceptions/auth.exceptions';
import {
  LoginAttempt,
  LoginAttemptTrackerPort,
  SuccessfulLogin,
  PlatformLogin,
} from '../application/ports/login-attempt-tracker.port';
import { HashPrefix, hashHex, recordId } from '../../common/hash.util';
import { SqlAdminAccountReader } from './sql-admin-account-reader';
import { SqlAuthSessionStore } from './sql-auth-session-store';

export const LOCKOUT_THRESHOLD = 5;
export const LOCKOUT_WINDOW_SECONDS = 900;

function remainingSeconds(expiresAt: number, now: number): number {
  return Math.max(1, Math.ceil((expiresAt - now) / 1000));
}

async function lockScope(manager: EntityManager, scope: string): Promise<void> {
  await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    scope,
  ]);
}

@Injectable()
export class SqlLoginAttemptTracker implements LoginAttemptTrackerPort {
  constructor(
    @InjectRepository(LoginAttemptEntity)
    private readonly attempts: Repository<LoginAttemptEntity>,
    @InjectRepository(LoginLockoutEntity)
    private readonly lockouts: Repository<LoginLockoutEntity>,
    private readonly accounts: SqlAdminAccountReader,
    private readonly sessions: SqlAuthSessionStore,
    private readonly config?: ConfigService,
  ) {}

  async reserve(input: {
    identifierHash: Buffer;
    ipHash: Buffer;
  }): Promise<LoginAttempt> {
    const ip = hashHex(input.ipHash);
    const identifier = hashHex(input.identifierHash);
    const limit = this.config?.loginIpLimit ?? DEFAULT_LOGIN_IP_LIMIT;
    const windowMs =
      (this.config?.loginIpWindowSeconds ?? DEFAULT_LOGIN_IP_WINDOW_SECONDS) *
      1000;

    const result = await this.attempts.manager.transaction(
      'READ COMMITTED',
      async (manager) => {
        await lockScope(manager, `login-ip:${ip}`);
        const now = Date.now();
        const attempts = manager.withRepository(this.attempts);
        const [lastBudgeted] = await attempts.find({
          select: { createdAt: true },
          where: { ipHash: ip, createdAt: MoreThan(new Date(now - windowMs)) },
          order: { createdAt: 'DESC' },
          skip: limit - 1,
          take: 1,
        });
        if (lastBudgeted) {
          return new LoginRateLimitedException(
            remainingSeconds(lastBudgeted.createdAt.getTime() + windowMs, now),
          );
        }

        const lock = await manager.withRepository(this.lockouts).findOneBy({
          identifierHash: identifier,
          lockedUntil: MoreThan(new Date(now)),
        });
        const id = recordId(HashPrefix.LOGIN_ATTEMPT);
        await attempts.insert({
          id,
          identifierHash: identifier,
          ipHash: ip,
          succeeded: false,
          failureCode: lock ? 'ACCOUNT_LOCKED' : 'PENDING',
          createdAt: new Date(now),
        });
        if (lock) {
          return new AccountLockedException(
            remainingSeconds(lock.lockedUntil.getTime(), now),
          );
        }
        return { id, identifierHash: input.identifierHash };
      },
    );
    if (result instanceof Error) {
      throw result;
    }
    return result;
  }

  async recordFailure(attempt: LoginAttempt): Promise<void> {
    await this.completeAttempt(attempt, (manager, identifierHash, now) =>
      this.rejectCredentials(manager, attempt.id, identifierHash, now),
    );
  }

  async completePlatformLogin(input: PlatformLogin): Promise<void> {
    await this.completeAttempt(
      input.attempt,
      async (manager, identifierHash, now) => {
        const current = await this.accounts.findByUsername(
          input.username,
          manager,
        );
        if (
          !current ||
          current.id !== input.account.id ||
          current.disabledAt !== null ||
          current.passwordHash !== input.account.passwordHash
        ) {
          await this.rejectCredentials(
            manager,
            input.attempt.id,
            identifierHash,
            now,
          );
          return new InvalidCredentialsException();
        }
        await this.sessions.create(input.session, manager, 'PLATFORM_ADMIN');
        await this.markSuccess(manager, input.attempt.id, identifierHash);
      },
    );
  }

  private async markSuccess(
    manager: EntityManager,
    attemptId: string,
    identifierHash: string,
  ) {
    await this.updatePending(manager, attemptId, identifierHash, null);
    await manager
      .withRepository(this.attempts)
      .update(
        { identifierHash, countsForLockout: true },
        { countsForLockout: false },
      );
    await manager.withRepository(this.lockouts).delete({ identifierHash });
  }

  async completeSuccess(input: SuccessfulLogin) {
    return this.completeAttempt(
      input.attempt,
      async (manager, identifierHash, now) => {
        const current = await this.accounts.findByEmailForUpdate(
          input.emailNormalized,
          manager,
        );
        if (
          current === null ||
          current.id !== input.account.id ||
          current.merchantId !== input.account.merchantId ||
          current.passwordHash !== input.account.passwordHash ||
          current.disabledAt !== null
        ) {
          await this.rejectCredentials(
            manager,
            input.attempt.id,
            identifierHash,
            now,
          );
          return new InvalidCredentialsException();
        }

        await this.markSuccess(manager, input.attempt.id, identifierHash);
        await this.sessions.create(input.session, manager);
        await this.accounts.touchLastLogin(current.id, manager);

        return { merchantStatus: current.merchantStatus };
      },
    );
  }

  private async completeAttempt<T>(
    attempt: LoginAttempt,
    finalize: (
      manager: EntityManager,
      identifierHash: string,
      now: number,
    ) => Promise<T | InvalidCredentialsException>,
  ): Promise<T> {
    const identifierHash = hashHex(attempt.identifierHash);
    const result = await this.attempts.manager.transaction(
      'READ COMMITTED',
      async (manager) => {
        await lockScope(manager, `login-identifier:${identifierHash}`);
        const now = Date.now();
        const lock = await manager.withRepository(this.lockouts).findOneBy({
          identifierHash,
          lockedUntil: MoreThan(new Date(now)),
        });
        if (lock) {
          await this.updatePending(
            manager,
            attempt.id,
            identifierHash,
            'ACCOUNT_LOCKED',
          );
          return new AccountLockedException(
            remainingSeconds(lock.lockedUntil.getTime(), now),
          );
        }
        return finalize(manager, identifierHash, now);
      },
    );
    if (result instanceof Error) {
      throw result;
    }
    return result;
  }

  private async rejectCredentials(
    manager: EntityManager,
    attemptId: string,
    identifierHash: string,
    now: number,
  ): Promise<void> {
    await this.updatePending(
      manager,
      attemptId,
      identifierHash,
      'BAD_CREDENTIALS',
    );
    const windowMs = LOCKOUT_WINDOW_SECONDS * 1000;
    const failures = await manager.withRepository(this.attempts).countBy({
      identifierHash,
      countsForLockout: true,
      createdAt: MoreThan(new Date(now - windowMs)),
    });
    if (failures >= LOCKOUT_THRESHOLD) {
      await manager.withRepository(this.lockouts).upsert(
        {
          identifierHash,
          lockedUntil: new Date(now + windowMs),
          attemptCount: failures,
          updatedAt: new Date(now),
        },
        ['identifierHash'],
      );
    }
  }

  private async updatePending(
    manager: EntityManager,
    id: string,
    identifierHash: string,
    failureCode: 'BAD_CREDENTIALS' | 'ACCOUNT_LOCKED' | null,
  ): Promise<void> {
    const result = await manager.withRepository(this.attempts).update(
      { id, identifierHash, failureCode: 'PENDING' },
      {
        succeeded: failureCode === null,
        failureCode,
        countsForLockout: failureCode === 'BAD_CREDENTIALS',
      },
    );
    if (result.affected !== 1) {
      throw new Error('Login attempt must be pending before completion');
    }
  }
}
