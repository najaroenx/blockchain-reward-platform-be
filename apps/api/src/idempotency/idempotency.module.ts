import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { IdempotencyKeyEntity } from '@app/database';
import { registerException } from '../common/http/exception-registry';
import {
  IdempotencyInProgressException,
  IdempotencyKeyConflictException,
  InvalidIdempotencyKeyException,
  MissingIdempotencyKeyException,
} from './idempotency.exceptions';
import { IdempotencyService } from './idempotency.service';

registerException(
  MissingIdempotencyKeyException,
  400,
  'IDEMPOTENCY_KEY_REQUIRED',
);
registerException(
  InvalidIdempotencyKeyException,
  400,
  'IDEMPOTENCY_KEY_INVALID',
);
registerException(
  IdempotencyKeyConflictException,
  409,
  'IDEMPOTENCY_KEY_REUSED',
);
registerException(
  IdempotencyInProgressException,
  409,
  'IDEMPOTENCY_KEY_IN_PROGRESS',
);

@Module({
  imports: [TypeOrmModule.forFeature([IdempotencyKeyEntity])],
  providers: [IdempotencyService],
  exports: [IdempotencyService],
})
export class IdempotencyModule {}
