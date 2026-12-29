import {
  BeforeApplicationShutdown,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { setTimeout as wait } from 'node:timers/promises';
import { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { postgresTransaction } from '../infrastructure/postgres-transaction';
import { signSellerStep } from '../listings/sign-seller-step';
import { WorkerTransaction } from '../runtime/outbox';
import { MerchantProvisionChainPort } from './merchant-provision-chain';
import {
  approvalStepName,
  loadMerchantProvisionTarget,
  merchantProvisionKind,
  MerchantProvisionNotReady,
  whitelistStepName,
} from './prepare-merchant-provision.handler';

const signedStepSchema = z.object({
  step_id: z.string(),
  operation_status: z.enum(['PENDING', 'SUBMITTED', 'ORPHANED']),
  raw_tx: z.instanceof(Buffer),
  tx_hash: z.string(),
});

const broadcastSteps = {
  whitelist: {
    index: 1,
    name: whitelistStepName,
    call: 'whitelistCall',
    ready: `s.status = o.status AND o.status IN ('PENDING', 'ORPHANED')`,
  },
  approval: {
    index: 2,
    name: approvalStepName,
    call: 'approvalCall',
    ready: `s.status IN ('PENDING', 'ORPHANED') AND o.status IN ('SUBMITTED', 'ORPHANED')
            AND EXISTS (SELECT 1 FROM operation_step s1
                         WHERE s1.operation_id = o.id AND s1.step_index = 1
                           AND s1.status = 'FINALIZED')`,
  },
} as const;

const failedOperationDelayMs = 10_000;

export class MerchantProvisionCoordinator
  implements
    OnApplicationBootstrap,
    BeforeApplicationShutdown,
    OnApplicationShutdown
{
  private readonly pool: Pool;
  private readonly logger = new Logger(MerchantProvisionCoordinator.name);
  private readonly stop = new AbortController();
  private readonly retryAt = new Map<string, number>();
  private running: Promise<void> | undefined;

  constructor(
    databaseUrl: string,
    private readonly chain: MerchantProvisionChainPort,
  ) {
    this.pool = new Pool({
      connectionString: databaseUrl,
      connectionTimeoutMillis: 3_000,
      max: 1,
    });
    this.pool.on('error', () =>
      this.logger.warn('Merchant provision coordinator database lost'),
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

  /** Attempts each stage once and reports whether any operation was picked up. */
  async tick(): Promise<boolean> {
    const whitelisted = await this.broadcastStep('whitelist');
    const signed = await this.signApprovalStep();
    const approved = await this.broadcastStep('approval');
    return whitelisted || signed || approved;
  }

  private async run(): Promise<void> {
    const signal = this.stop.signal;
    while (!signal.aborted) {
      let delayMs = 250;
      try {
        if (await this.tick()) continue;
      } catch (error: unknown) {
        delayMs = 2_000;
        this.logger.warn({
          event: 'merchant_provision_coordinator_retry',
          error: error instanceof Error ? error.name : 'UnknownError',
        });
      }
      await wait(delayMs, undefined, { signal }).catch((error: unknown) => {
        if (!signal.aborted) throw error;
      });
    }
  }

  private broadcastStep(which: keyof typeof broadcastSteps): Promise<boolean> {
    const step = broadcastSteps[which];
    return this.withNextOperation(
      `SELECT o.id AS operation_id, o.status AS operation_status,
              s.id AS step_id, s.raw_tx, s.tx_hash
         FROM operation_step s
         JOIN operation o ON o.id = s.operation_id
         JOIN signer ON signer.address = s.signer_address AND signer.enabled
        WHERE o.kind = $1 AND o.id <> ALL ($2::text[])
          AND s.step_index = $3 AND s.name = $4
          AND s.raw_tx IS NOT NULL AND s.tx_hash IS NOT NULL
          AND ${step.ready}
        ORDER BY s.signer_address, s.nonce
        LIMIT 1
        FOR UPDATE OF o, s SKIP LOCKED`,
      [step.index, step.name],
      async (db, operationId, row) => {
        const candidate = signedStepSchema.parse(row);
        const target = await loadMerchantProvisionTarget(db, operationId);
        await this.chain.broadcast(
          { raw: candidate.raw_tx, hash: candidate.tx_hash },
          this.chain[step.call](target.wallet_address),
        );
        await db.query(
          `UPDATE operation_step
              SET status = 'SUBMITTED',
                  submitted_at = coalesce(submitted_at, clock_timestamp())
            WHERE id = $1`,
          [candidate.step_id],
        );
        if (candidate.operation_status !== 'SUBMITTED') {
          await db.query(
            `SELECT set_config('app.operation_actor', 'SYSTEM', true),
                    set_config('app.operation_event_tx_hash', $1, true),
                    set_config('app.operation_event_metadata', $2, true)`,
            [
              candidate.tx_hash,
              JSON.stringify({ stepName: step.name, stepIndex: step.index }),
            ],
          );
          await db.query(
            `UPDATE operation SET status = 'SUBMITTED' WHERE id = $1`,
            [operationId],
          );
        }
        this.logger.log({
          event: 'merchant_provision_step_submitted',
          operationId,
          stepName: step.name,
          txHash: candidate.tx_hash,
        });
      },
    );
  }

  private signApprovalStep(): Promise<boolean> {
    return this.withNextOperation(
      `SELECT o.id AS operation_id
         FROM operation o
         JOIN operation_step s1
           ON s1.operation_id = o.id AND s1.step_index = 1 AND s1.name = $3
         JOIN operation_step s2
           ON s2.operation_id = o.id AND s2.step_index = 2 AND s2.name = $4
        WHERE o.kind = $1 AND o.id <> ALL ($2::text[])
          AND o.status = 'SUBMITTED'
          AND s1.status = 'FINALIZED'
          AND s2.status = 'PENDING' AND s2.raw_tx IS NULL
        ORDER BY o.created_at, o.id
        LIMIT 1
        FOR UPDATE OF o, s2 SKIP LOCKED`,
      [whitelistStepName, approvalStepName],
      async (db, operationId) => {
        const target = await loadMerchantProvisionTarget(db, operationId);
        if (target.step1_status !== 'FINALIZED' || target.step2_signed) {
          throw new MerchantProvisionNotReady();
        }
        const signed = await signSellerStep(
          db,
          {
            stepId: target.step2_id,
            sellerWalletAddress: target.wallet_address,
            walletKeyRef: target.wallet_key_ref,
          },
          this.chain,
          (nonce, keyRef) =>
            this.chain.signApproval(target.wallet_address, nonce, keyRef),
        );
        this.logger.log({
          event: 'merchant_provision_step_signed',
          operationId,
          stepName: approvalStepName,
          txHash: signed.txHash,
        });
      },
    );
  }

  /**
   * Runs one stage for the next eligible operation in its own transaction. An operation that
   * fails is set aside for a while, so one broken wallet cannot hold up every other merchant.
   */
  private async withNextOperation(
    candidateSql: string,
    parameters: readonly unknown[],
    work: (
      db: WorkerTransaction,
      operationId: string,
      row: Record<string, unknown>,
    ) => Promise<void>,
  ): Promise<boolean> {
    let operationId: string | undefined;
    try {
      return await postgresTransaction(this.pool, async (client) => {
        const db = asWorkerTransaction(client);
        const [row] = await db.query(candidateSql, [
          merchantProvisionKind,
          this.setAside(),
          ...parameters,
        ]);
        if (!row) return false;
        operationId = String(row.operation_id);
        await work(db, operationId, row);
        return true;
      });
    } catch (error: unknown) {
      if (operationId === undefined) throw error;
      this.retryAt.set(operationId, Date.now() + failedOperationDelayMs);
      this.logger.warn({
        event: 'merchant_provision_operation_retry',
        operationId,
        error: error instanceof Error ? error.name : 'UnknownError',
      });
      return true;
    }
  }

  private setAside(): string[] {
    const now = Date.now();
    for (const [operationId, retryAt] of this.retryAt) {
      if (retryAt <= now) this.retryAt.delete(operationId);
    }
    return [...this.retryAt.keys()];
  }
}

function asWorkerTransaction(client: PoolClient): WorkerTransaction {
  return {
    query: async (sql, parameters = []) =>
      (await client.query<Record<string, unknown>>(sql, [...parameters])).rows,
  };
}
