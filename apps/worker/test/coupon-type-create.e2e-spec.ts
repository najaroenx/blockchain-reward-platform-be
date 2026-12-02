import { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { Pool } from 'pg';
import { CouponTypeBroadcaster } from '../src/coupon-types/infrastructure/coupon-type-broadcaster';
import {
  couponTypeCreateKind,
  prepareCouponType,
} from '../src/coupon-types/infrastructure/prepare-coupon-type.handler';
import { WorkerModule } from '../src/worker.module';

const databaseUrl = process.env.TEST_POSTGRES_URL;
const postgresSuite = databaseUrl ? describe : describe.skip;

postgresSuite('Coupon Type Worker on PostgreSQL', () => {
  let database: Pool;
  let app: INestApplicationContext | undefined;
  const id = randomUUID();
  const owner = `0x${randomUUID().replace(/-/g, '')}00000000`;
  const txHash = `0x${randomUUID().replace(/-/g, '').repeat(2)}`;
  const raw = Buffer.from('signed-coupon-fixture');

  beforeAll(() => {
    database = new Pool({ connectionString: databaseUrl });
  });

  afterAll(async () => {
    await app?.close();
    await database.query('DELETE FROM operation WHERE id = $1', [id]);
    await database.query('DELETE FROM coupon_type WHERE id = $1', [id]);
    await database.query('DELETE FROM merchant WHERE id = $1', [id]);
    await database.query('DELETE FROM signer WHERE address = $1', [owner]);
    await database.end();
  });

  it('commits the signed transaction before broadcast and retries the same bytes after an uncertain send', async () => {
    await database.query(
      `INSERT INTO merchant (id, name, status, activated_at)
       VALUES ($1, 'Coupon Worker Test', 'ACTIVE', now())`,
      [id],
    );
    await database.query(
      `INSERT INTO coupon_type (id, merchant_id, name, name_normalized, face_value, total_supply, starts_at, expires_at)
       VALUES ($1, $1, 'Worker coupon', 'worker coupon', '100', 10,
               date_trunc('second', now()), date_trunc('second', now()) + interval '1 day')`,
      [id],
    );
    await database.query(
      `INSERT INTO operation (id, kind, actor_scope, subject_id, payload)
       VALUES ($1, $2, 'merchant:' || $1, $1, '{}')`,
      [id, couponTypeCreateKind],
    );
    await database.query(
      `INSERT INTO operation_step (id, operation_id, step_index, name)
       VALUES ($1, $1, 1, 'createCouponType')`,
      [id],
    );
    await database.query(
      `INSERT INTO outbox (id, operation_id, topic, payload)
       VALUES ($1, $1, 'coupon.type.create.v1', '{}')`,
      [id],
    );
    await database.query(
      `INSERT INTO signer (address, key_ref) VALUES ($1, 'test-coupon-owner')`,
      [owner],
    );
    const chain = {
      ownerAddress: owner,
      pendingNonce: jest.fn(async () => 4),
      signCreate: jest.fn(async () => ({ raw, hash: txHash })),
      broadcast: jest.fn(async (bytes: Uint8Array, hash: string) => {
        const result = await database.query(
          `SELECT raw_tx, tx_hash, nonce, sent_at IS NOT NULL AS acknowledged
           FROM operation_step JOIN outbox USING (operation_id)
           WHERE operation_step.id = $1`,
          [id],
        );
        expect(result.rows[0]).toEqual({
          raw_tx: raw,
          tx_hash: txHash,
          nonce: '4',
          acknowledged: true,
        });
        expect(Buffer.from(bytes)).toEqual(raw);
        expect(hash).toBe(txHash);
        if (chain.broadcast.mock.calls.length === 1) {
          throw new Error('RPC connection closed before the reply');
        }
      }),
      close: jest.fn(),
    };
    const broadcaster = new CouponTypeBroadcaster(databaseUrl, chain);
    app = await NestFactory.createApplicationContext(
      WorkerModule.register(
        new Map([[couponTypeCreateKind, prepareCouponType(chain)]]),
        { DATABASE_URL: databaseUrl },
        [{ provide: CouponTypeBroadcaster, useValue: broadcaster }],
      ),
      { logger: false },
    );
    const readState = async () => {
      const result = await database.query(
        `SELECT o.status, c.status AS coupon_status, e.tx_hash AS event_hash,
                s.next_nonce::text, a.outcome
         FROM operation o JOIN coupon_type c ON c.id = o.subject_id
         JOIN operation_event e ON e.operation_id = o.id AND e.to_status = 'SUBMITTED'
         JOIN operation_step st ON st.operation_id = o.id
         JOIN signer s ON s.address = st.signer_address
         JOIN worker_attempt a ON a.outbox_id = $1
         WHERE o.id = $1`,
        [id],
      );
      return result.rows[0];
    };
    const stopAt = Date.now() + 10_000;
    let result = await readState();
    while (!result && Date.now() < stopAt) {
      await wait(50);
      result = await readState();
    }
    expect(result).toEqual({
      status: 'SUBMITTED',
      coupon_status: 'REQUESTED',
      event_hash: txHash,
      next_nonce: '5',
      outcome: 'SUCCEEDED',
    });
    expect(chain.signCreate).toHaveBeenCalledTimes(1);
    expect(chain.broadcast).toHaveBeenCalledTimes(2);
  }, 15_000);
});
