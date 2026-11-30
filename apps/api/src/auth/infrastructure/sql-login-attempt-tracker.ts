import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { LoginAttemptEntity, LoginLockoutEntity } from '@app/database';
import { MoreThan, Repository } from 'typeorm';
import { LoginAttemptTrackerPort } from '../application/ports/login-attempt-tracker.port';
import { hashHex, recordId } from './hash.util';

export const LOCKOUT_THRESHOLD = 5;
export const LOCKOUT_WINDOW_SECONDS = 900;

@Injectable()
export class SqlLoginAttemptTracker implements LoginAttemptTrackerPort {
  constructor(
    @InjectRepository(LoginAttemptEntity)
    private readonly attempts: Repository<LoginAttemptEntity>,
    @InjectRepository(LoginLockoutEntity)
    private readonly lockouts: Repository<LoginLockoutEntity>,
  ) {}

  async isLocked(identifierHash: Buffer): Promise<boolean> {
    const lock = await this.lockouts.findOneBy({
      identifierHash: hashHex(identifierHash),
    });
    return lock !== null && lock.lockedUntil.getTime() > Date.now();
  }

  async recordFailure(identifierHash: Buffer, ipHash: Buffer): Promise<void> {
    const hashed = hashHex(identifierHash);
    await this.attempts.insert({
      id: recordId('la'),
      identifierHash: hashed,
      ipHash: hashHex(ipHash),
      succeeded: false,
      failureCode: 'BAD_CREDENTIALS',
    });

    const since = new Date(Date.now() - LOCKOUT_WINDOW_SECONDS * 1000);
    const fails = await this.attempts.count({
      where: {
        identifierHash: hashed,
        succeeded: false,
        createdAt: MoreThan(since),
      },
    });

    if (fails >= LOCKOUT_THRESHOLD) {
      const lockedUntil = new Date(Date.now() + LOCKOUT_WINDOW_SECONDS * 1000);
      const existing = await this.lockouts.findOneBy({
        identifierHash: hashed,
      });
      if (!existing) {
        await this.lockouts.insert({
          identifierHash: hashed,
          lockedUntil,
          attemptCount: fails,
        });
      } else {
        await this.lockouts.update(
          { identifierHash: hashed },
          { lockedUntil, attemptCount: fails },
        );
      }
    }
  }

  async recordSuccess(identifierHash: Buffer, ipHash: Buffer): Promise<void> {
    const hashed = hashHex(identifierHash);
    await this.attempts.insert({
      id: recordId('la'),
      identifierHash: hashed,
      ipHash: hashHex(ipHash),
      succeeded: true,
      failureCode: null,
    });
    await this.lockouts.delete({ identifierHash: hashed });
  }
}
