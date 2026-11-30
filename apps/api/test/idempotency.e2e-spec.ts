import { randomUUID } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { IdempotencyService } from '../src/idempotency/idempotency.service';
import {
  IdempotencyInProgressException,
  IdempotencyKeyConflictException,
} from '../src/idempotency/idempotency.exceptions';
import { AppModule } from './../src/app.module';

const SCOPE = 'coupons.issue';
const FINGERPRINT_A = '0x' + 'a'.repeat(64);
const FINGERPRINT_B = '0x' + 'b'.repeat(64);

function future(): Date {
  return new Date(Date.now() + 72 * 60 * 60 * 1000);
}

describe('Idempotency (e2e)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let service: IdempotencyService;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    await app.init();
    dataSource = app.get(DataSource);
    service = app.get(IdempotencyService);
  });

  afterAll(async () => {
    await dataSource.query('DELETE FROM idempotency_key WHERE scope = $1', [
      SCOPE,
    ]);
    await app.close();
  });

  it('reserving a fresh key returns null', async () => {
    const result = await service.reserve(
      SCOPE,
      `order-${randomUUID()}`,
      FINGERPRINT_A,
      future(),
    );
    expect(result).toBeNull();
  });

  it('reserving a completed key replays its stored response', async () => {
    const key = `order-${randomUUID()}`;
    await service.reserve(SCOPE, key, FINGERPRINT_A, future());
    await service.complete(SCOPE, key, 201, { id: 'abc' });

    const replay = await service.reserve(SCOPE, key, FINGERPRINT_A, future());

    expect(replay).not.toBeNull();
    expect(replay!.responseStatus).toBe(201);
    expect(replay!.responseBody).toEqual({ id: 'abc' });
  });

  it('reserving a pending key throws IdempotencyInProgressException', async () => {
    const key = `order-${randomUUID()}`;
    await service.reserve(SCOPE, key, FINGERPRINT_A, future());

    await expect(
      service.reserve(SCOPE, key, FINGERPRINT_A, future()),
    ).rejects.toBeInstanceOf(IdempotencyInProgressException);
  });

  it('reserving with a mismatched fingerprint throws IdempotencyKeyConflictException', async () => {
    const key = `order-${randomUUID()}`;
    await service.reserve(SCOPE, key, FINGERPRINT_A, future());

    await expect(
      service.reserve(SCOPE, key, FINGERPRINT_B, future()),
    ).rejects.toBeInstanceOf(IdempotencyKeyConflictException);
  });

  it('completing without a reservation throws', async () => {
    await expect(
      service.complete(SCOPE, 'never-reserved', 200, {}),
    ).rejects.toThrow();
  });
});
