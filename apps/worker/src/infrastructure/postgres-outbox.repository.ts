import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Pool, PoolClient } from 'pg';
import {
  ClaimedJob,
  LeaseLost,
  OperationHandler,
  OutboxRepository,
} from '../runtime/outbox';
import { WorkerSettings } from '../runtime/settings';

const candidateSql = `
  SELECT q.id AS outbox_id, q.operation_id, q.topic, q.payload, o.kind
    FROM outbox q JOIN operation o ON o.id = q.operation_id
    LEFT JOIN LATERAL (
      SELECT lease_until, outcome, retry_at FROM worker_attempt
       WHERE outbox_id = q.id ORDER BY attempt_no DESC LIMIT 1
    ) a ON true
   WHERE q.sent_at IS NULL AND o.kind = ANY($1::text[]) AND o.status = 'PENDING'
     AND (a.lease_until IS NULL
       OR (a.outcome IS NULL AND a.lease_until <= clock_timestamp())
       OR (a.outcome = 'RETRY' AND a.retry_at <= clock_timestamp()))
     AND NOT EXISTS (
       SELECT 1 FROM operation_step s WHERE s.operation_id = o.id
         AND (s.status <> 'PENDING' OR s.tx_hash IS NOT NULL OR s.submitted_at IS NOT NULL)
     )
   ORDER BY q.created_at, q.id
   LIMIT 1 FOR UPDATE OF q, o SKIP LOCKED`;

const ownsLease = `id = $1 AND outbox_id = $2
  AND finished_at IS NULL AND lease_until > clock_timestamp()`;

type Candidate = {
  outbox_id: string;
  operation_id: string;
  topic: string;
  kind: string;
  payload: unknown;
};

@Injectable()
export class PostgresOutboxRepository
  extends OutboxRepository
  implements OnApplicationShutdown
{
  private readonly pool: Pool;
  private readonly logger = new Logger(PostgresOutboxRepository.name);

  constructor(settings: WorkerSettings) {
    super();
    this.pool = new Pool({
      connectionString: settings.databaseUrl,
      connectionTimeoutMillis: 3000,
    });
    this.pool.on('error', () =>
      this.logger.warn('Worker database connection lost'),
    );
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }

  async claim(
    kinds: readonly string[],
    workerId: string,
    leaseMs: number,
  ): Promise<ClaimedJob | undefined> {
    return this.transaction(async (client) => {
      const candidate = (await client.query<Candidate>(candidateSql, [kinds]))
        .rows[0];
      if (
        !candidate ||
        !(await this.hasUnsubmittedSteps(client, candidate.operation_id))
      )
        return;

      // An earlier transaction may have changed the attempt before we locked the outbox.
      const previous = (
        await client.query<{
          id: string;
          attempt_no: number;
          outcome: 'RETRY' | 'SUCCEEDED' | null;
          ready: boolean | null;
        }>(
          `SELECT id, attempt_no, outcome,
                coalesce(retry_at, lease_until) <= clock_timestamp() AS ready
           FROM worker_attempt WHERE outbox_id = $1 ORDER BY attempt_no DESC LIMIT 1`,
          [candidate.outbox_id],
        )
      ).rows[0];
      if (previous) {
        if (!previous.ready || previous.outcome === 'SUCCEEDED') return;
        if (
          previous.outcome === null &&
          !(await this.expire(client, previous.id))
        )
          return;
      }
      const leaseId = randomUUID();
      const attempt = (previous?.attempt_no ?? 0) + 1;
      await client.query(
        `INSERT INTO worker_attempt (id, outbox_id, attempt_no, worker_id, lease_until)
         VALUES ($1, $2, $3, $4, clock_timestamp() + $5::bigint * interval '1 millisecond')`,
        [leaseId, candidate.outbox_id, attempt, workerId, leaseMs],
      );
      return {
        outboxId: candidate.outbox_id,
        operationId: candidate.operation_id,
        kind: candidate.kind,
        topic: candidate.topic,
        payload: candidate.payload,
        leaseId,
        attempt,
      };
    });
  }

  async renew(job: ClaimedJob, leaseMs: number): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE worker_attempt
          SET lease_until = clock_timestamp() + $3::bigint * interval '1 millisecond'
        WHERE ${ownsLease}`,
      [job.leaseId, job.outboxId, leaseMs],
    );
    return result.rowCount === 1;
  }

  async execute(job: ClaimedJob, handler: OperationHandler): Promise<void> {
    await this.transaction(async (client) => {
      const lease = [job.leaseId, job.outboxId];
      if (
        (
          await client.query(
            `SELECT id FROM worker_attempt WHERE ${ownsLease}`,
            lease,
          )
        ).rowCount !== 1
      ) {
        throw new LeaseLost();
      }
      await handler(
        {
          query: async (sql, parameters = []) =>
            (
              await client.query<Record<string, unknown>>(sql, [...parameters])
            ).rows,
        },
        job,
      );
      const finished = await client.query(
        `UPDATE worker_attempt SET outcome = 'SUCCEEDED', finished_at = clock_timestamp()
          WHERE ${ownsLease}`,
        lease,
      );
      if (finished.rowCount !== 1) throw new LeaseLost();
      const sent = await client.query(
        'UPDATE outbox SET sent_at = clock_timestamp() WHERE id = $1 AND sent_at IS NULL',
        [job.outboxId],
      );
      if (sent.rowCount !== 1) throw new LeaseLost();
    });
  }

  async retry(
    job: ClaimedJob,
    delayMs: number,
    errorType: string,
  ): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE worker_attempt SET outcome = 'RETRY', finished_at = clock_timestamp(),
         retry_at = clock_timestamp() + $3::bigint * interval '1 millisecond', error_type = $4
       WHERE ${ownsLease}`,
      [job.leaseId, job.outboxId, delayMs, errorType],
    );
    return result.rowCount === 1;
  }

  private async expire(client: PoolClient, id: string): Promise<boolean> {
    // Finishing a job takes the attempt lock before the outbox lock. Skip that attempt.
    const result = await client.query(
      `UPDATE worker_attempt SET outcome = 'RETRY', finished_at = clock_timestamp(),
         retry_at = clock_timestamp(), error_type = 'LeaseExpired'
       WHERE id = (SELECT id FROM worker_attempt
                    WHERE id = $1 AND finished_at IS NULL AND lease_until <= clock_timestamp()
                    FOR UPDATE SKIP LOCKED)`,
      [id],
    );
    return result.rowCount === 1;
  }

  private async hasUnsubmittedSteps(
    client: PoolClient,
    operationId: string,
  ): Promise<boolean> {
    // A locked step may be recording submission before it can update the operation.
    const result = await client.query<{ ready: boolean }>(
      `SELECT NOT EXISTS (
        SELECT 1 FROM operation_step s WHERE s.operation_id = $1
          AND NOT EXISTS (
            SELECT 1 FROM operation_step available WHERE available.id = s.id
              AND available.status = 'PENDING' AND available.tx_hash IS NULL
              AND available.submitted_at IS NULL
            FOR UPDATE OF available SKIP LOCKED
          )
      ) AS ready`,
      [operationId],
    );
    return result.rows[0]?.ready === true;
  }

  private async transaction<T>(
    work: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        discard = true;
      }
      throw error;
    } finally {
      client.release(discard);
    }
  }
}
