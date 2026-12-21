import {
  BeforeApplicationShutdown,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { setTimeout as wait } from 'node:timers/promises';
import { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { postgresTransaction } from './postgres-transaction';

const signedStepSchema = z.object({
  id: z.string(),
  operation_id: z.string(),
  raw_tx: z.instanceof(Buffer),
  tx_hash: z.string(),
});

export class SignedStepBroadcaster
  implements
    OnApplicationBootstrap,
    BeforeApplicationShutdown,
    OnApplicationShutdown
{
  private readonly pool: Pool;
  private readonly logger = new Logger(SignedStepBroadcaster.name);
  private readonly stop = new AbortController();
  private running: Promise<void> | undefined;

  constructor(
    databaseUrl: string,
    private readonly chain: {
      broadcast(raw: Uint8Array, hash: string): Promise<void>;
      close(): void;
    },
    private readonly operation: {
      kind: string;
      stepName: string;
      signerAddress: string;
      logPrefix: string;
      verify?: (
        client: PoolClient,
        operationId: string,
        raw: Buffer,
      ) => Promise<void>;
      recoverOrphaned?: boolean;
    },
  ) {
    this.pool = new Pool({
      connectionString: databaseUrl,
      connectionTimeoutMillis: 3_000,
      max: 1,
    });
    this.pool.on('error', () =>
      this.logger.warn('Broadcast database connection lost'),
    );
  }

  onApplicationBootstrap(): void {
    this.running = this.run();
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.stop.abort();
    await this.running;
  }

  async onApplicationShutdown(): Promise<void> {
    this.chain.close();
    await this.pool.end();
  }

  private async run(): Promise<void> {
    const signal = this.stop.signal;
    while (!signal.aborted) {
      let delayMs = 250;
      try {
        const result = await this.broadcastNext();
        if (result) {
          this.logger.log({
            event: this.operation.logPrefix + '_submitted',
            ...result,
          });
          continue;
        }
      } catch {
        delayMs = 2_000;
        this.logger.warn({
          event: this.operation.logPrefix + '_broadcast_retry',
        });
      }
      await wait(delayMs, undefined, { signal }).catch((error: unknown) => {
        if (!signal.aborted) throw error;
      });
    }
  }

  private broadcastNext() {
    return postgresTransaction(this.pool, async (client) => {
      const { rows } = await client.query(
        `SELECT step.id, step.operation_id, step.raw_tx, step.tx_hash
         FROM operation_step step
         JOIN operation o ON o.id = step.operation_id
         JOIN signer ON signer.address = step.signer_address AND signer.enabled
         WHERE o.kind = $1 AND (o.status='PENDING' OR ($4 AND o.status='ORPHANED'))
           AND step.name = $3 AND step.status=o.status
           AND step.raw_tx IS NOT NULL AND step.tx_hash IS NOT NULL
           AND lower(step.signer_address) = lower($2)
         ORDER BY step.nonce
         LIMIT 1 FOR UPDATE OF o, step`,
        [
          this.operation.kind,
          this.operation.signerAddress,
          this.operation.stepName,
          this.operation.recoverOrphaned ?? false,
        ],
      );
      if (rows.length === 0) return undefined;
      const step = signedStepSchema.parse(rows[0]);
      await this.operation.verify?.(client, step.operation_id, step.raw_tx);
      await this.chain.broadcast(step.raw_tx, step.tx_hash);
      await client.query(
        `UPDATE operation_step SET status = 'SUBMITTED', submitted_at = clock_timestamp()
         WHERE id = $1`,
        [step.id],
      );
      await client.query(
        "SELECT set_config('app.operation_event_tx_hash', $1, true)",
        [step.tx_hash],
      );
      await client.query(
        "UPDATE operation SET status = 'SUBMITTED' WHERE id = $1",
        [step.operation_id],
      );
      return { operationId: step.operation_id, txHash: step.tx_hash };
    });
  }
}
