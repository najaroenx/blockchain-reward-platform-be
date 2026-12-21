import { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { Pool } from 'pg';
import { PostgresOutboxRepository } from '../src/infrastructure/postgres-outbox.repository';
import { LeaseLost, OperationHandler } from '../src/runtime/outbox';
import { WorkerSettings } from '../src/runtime/settings';
import { WorkerModule } from '../src/worker.module';

const databaseUrl = process.env.TEST_POSTGRES_URL;
const postgresSuite = databaseUrl ? describe : describe.skip;
const kind = 'POINT_TRANSFER';
const saveEffect: OperationHandler = async (connection, job) => {
  await connection.query(
    `UPDATE operation SET status = 'MANUAL_REVIEW',
       error_note = coalesce(error_note, '') || 'effect'
       WHERE id = $1`,
    [job.operationId],
  );
};

postgresSuite('Worker with the PostgreSQL migration schema', () => {
  jest.setTimeout(25_000);
  let pool: Pool;
  const workers: INestApplicationContext[] = [];
  const operationIds: string[] = [];

  beforeAll(() => {
    pool = new Pool({ connectionString: databaseUrl });
  });

  afterEach(async () => {
    await Promise.all(workers.splice(0).map((app) => app.close()));
    await pool.query('DELETE FROM operation WHERE id = ANY($1::text[])', [
      operationIds.splice(0),
    ]);
  });

  afterAll(async () => {
    await pool.end();
  });

  async function seed(operationKind = kind): Promise<string> {
    const id = randomUUID();
    operationIds.push(id);
    await pool.query(
      `INSERT INTO operation (id, kind, actor_scope, payload)
       VALUES ($1, $2, 'system:worker-test', '{}')`,
      [id, operationKind],
    );
    await pool.query(
      `INSERT INTO outbox (id, operation_id, topic, payload)
       VALUES ($1, $2, 'worker.test.v1', '{}')`,
      [`outbox-${id}`, id],
    );
    return id;
  }

  async function start(handler: OperationHandler = saveEffect): Promise<void> {
    const module = WorkerModule.register(new Map([[kind, handler]]), {
      DATABASE_URL: databaseUrl,
      WORKER_LEASE_SECONDS: '1',
    });
    workers.push(
      await NestFactory.createApplicationContext(module, { logger: false }),
    );
  }

  async function history(id: string) {
    return (
      await pool.query(
        `SELECT from_status, to_status, metadata FROM operation_event
        WHERE operation_id = $1 ORDER BY seq`,
        [id],
      )
    ).rows;
  }

  async function waitForAck(id: string, timeoutMs = 10_000) {
    await waitUntil(
      async () =>
        (
          await pool.query(
            'SELECT sent_at IS NOT NULL AS sent FROM outbox WHERE operation_id = $1',
            [id],
          )
        ).rows[0]?.sent === true,
      timeoutMs,
    );
    expect(
      (
        await pool.query(
          'SELECT status, error_note FROM operation WHERE id = $1',
          [id],
        )
      ).rows[0],
    ).toEqual({ status: 'MANUAL_REVIEW', error_note: 'effect' });
  }

  it('picks up a new job within five seconds and only acknowledges it once', async () => {
    const unsupported = await seed('COUPON_ISSUE');
    await Promise.all([start(), start()]);
    const id = await seed();
    await waitForAck(id, 5_000);
    expect((await history(id)).map((event) => event.to_status)).toEqual([
      'PENDING',
      'MANUAL_REVIEW',
    ]);
    expect(
      (
        await pool.query(
          'SELECT outcome FROM worker_attempt WHERE outbox_id = $1',
          [`outbox-${id}`],
        )
      ).rows,
    ).toEqual([{ outcome: 'SUCCEEDED' }]);
    expect(
      (
        await pool.query('SELECT sent_at FROM outbox WHERE operation_id = $1', [
          unsupported,
        ])
      ).rows[0].sent_at,
    ).toBeNull();
  });

  it('rejects redelivery of an acknowledged claim before running its handler again', async () => {
    const id = await seed();
    const repository = new PostgresOutboxRepository(
      new WorkerSettings(databaseUrl, 30_000),
    );
    const handler = jest.fn(saveEffect);
    try {
      const job = await repository.claim([kind], 'test-worker', 30_000);
      if (!job) throw new Error('Expected to claim the seeded job');

      await repository.execute(job, handler);
      await waitForAck(id);

      await expect(repository.execute(job, handler)).rejects.toBeInstanceOf(
        LeaseLost,
      );
      expect(handler).toHaveBeenCalledTimes(1);
    } finally {
      await repository.onApplicationShutdown();
    }
  });

  it('rolls back three failed effects and records each backoff in operation_event', async () => {
    const id = await seed();
    await start(async (connection, job) => {
      await saveEffect(connection, job);
      if (job.attempt <= 3) throw new Error('test retry');
    });
    await waitForAck(id);
    const events = await history(id);
    expect(events.map((event) => event.to_status)).toEqual([
      'PENDING',
      'PENDING',
      'PENDING',
      'PENDING',
      'MANUAL_REVIEW',
    ]);
    expect(events.slice(1, 4).map((event) => event.metadata.attempt)).toEqual([
      1, 2, 3,
    ]);
    const { rows } = await pool.query(
      `SELECT outcome, extract(epoch FROM (retry_at - finished_at))::float8 AS delay
        FROM worker_attempt WHERE outbox_id = $1 ORDER BY attempt_no`,
      [`outbox-${id}`],
    );
    expect(rows.map((row) => row.outcome)).toEqual([
      'RETRY',
      'RETRY',
      'RETRY',
      'SUCCEEDED',
    ]);
    [1, 2, 4].forEach((seconds, index) => {
      expect(rows[index].delay).toBeCloseTo(seconds, 1);
    });
  });

  it('recovers the configured lease after a worker dies mid-transaction', async () => {
    const id = await seed();
    const child = spawn(
      process.execPath,
      ['-r', 'ts-node/register/transpile-only', '-e', dyingWorker],
      {
        env: {
          ...process.env,
          DATABASE_URL: databaseUrl,
          WORKER_LEASE_SECONDS: '1',
        },
        stdio: 'pipe',
      },
    );
    const exit = once(child, 'exit');
    try {
      await waitForChildHandler(child);
    } finally {
      child.kill('SIGKILL');
      await exit;
    }
    const { rows } = await pool.query(
      `SELECT extract(epoch FROM lease_until - clock_timestamp())::float8 AS remaining
         FROM worker_attempt WHERE outbox_id = $1`,
      [`outbox-${id}`],
    );
    expect(rows[0].remaining).toBeLessThanOrEqual(1);
    await start();
    await waitForAck(id);
    expect((await history(id)).map((event) => event.to_status)).toEqual([
      'PENDING',
      'PENDING',
      'MANUAL_REVIEW',
    ]);
    expect(
      (
        await pool.query(
          'SELECT outcome, error_type FROM worker_attempt WHERE outbox_id = $1 ORDER BY attempt_no',
          [`outbox-${id}`],
        )
      ).rows,
    ).toEqual([
      { outcome: 'RETRY', error_type: 'LeaseExpired' },
      { outcome: 'SUCCEEDED', error_type: null },
    ]);
  });

  it('leaves expired jobs with a transaction hash for chain reconciliation', async () => {
    const id = await seed();
    const repository = new PostgresOutboxRepository(
      new WorkerSettings(databaseUrl, 1000),
    );
    try {
      const first = await repository.claim([kind], 'first', 1000);
      expect(first?.operationId).toBe(id);
      await pool.query(
        `INSERT INTO operation_step (id, operation_id, step_index, name, tx_hash)
         VALUES ($1, $2, 1, 'transfer', $3)`,
        [randomUUID(), id, `0x${'a'.repeat(64)}`],
      );
      await pool.query(
        'UPDATE worker_attempt SET lease_until = clock_timestamp() WHERE id = $1',
        [first?.leaseId],
      );
      expect(await repository.claim([kind], 'second', 1000)).toBeUndefined();
      expect(
        (
          await pool.query(
            'SELECT outcome FROM worker_attempt WHERE outbox_id = $1',
            [`outbox-${id}`],
          )
        ).rows,
      ).toEqual([{ outcome: null }]);
    } finally {
      await repository.onApplicationShutdown();
    }
  });
});

async function waitUntil(predicate: () => Promise<boolean>, duration: number) {
  const deadline = Date.now() + duration;
  while (!(await predicate())) {
    if (Date.now() >= deadline)
      throw new Error('Worker did not finish before the deadline');
    await wait(30);
  }
}

async function waitForChildHandler(child: ChildProcessWithoutNullStreams) {
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  await waitUntil(async () => {
    if (child.exitCode !== null) throw new Error(stderr);
    return stdout.includes('handled');
  }, 10_000);
}

const dyingWorker = `
  const { NestFactory } = require('@nestjs/core');
  const { WorkerModule } = require('./apps/worker/src/worker.module');
  NestFactory.createApplicationContext(WorkerModule.register(new Map([
    ['POINT_TRANSFER', async (connection, job) => {
      await connection.query("UPDATE operation SET error_note = 'uncommitted' WHERE id = $1",
        [job.operationId]);
      process.stdout.write('handled\\n');
      await new Promise(() => {});
    }],
  ])), { logger: false });
`;
