import {
  BeforeApplicationShutdown,
  Injectable,
  Logger,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { setTimeout as wait } from 'node:timers/promises';
import { Pool } from 'pg';
import { WorkerSettings } from '../runtime/settings';

@Injectable()
export class DepositReconciler
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger(DepositReconciler.name);
  private readonly pool: Pool;
  private readonly stop = new AbortController();
  private running?: Promise<void>;

  constructor(settings: WorkerSettings) {
    this.pool = new Pool({
      connectionString: settings.databaseUrl,
      max: 1,
      connectionTimeoutMillis: 3000,
    });
    this.pool.on('error', () =>
      this.logger.warn('Deposit reconciliation connection lost'),
    );
  }

  onApplicationBootstrap(): void {
    this.running = this.run();
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.stop.abort();
    await this.running;
    await this.pool.end();
  }

  private async run(): Promise<void> {
    const { signal } = this.stop;
    while (!signal.aborted) {
      try {
        if (await this.enqueuePending()) continue;
      } catch (error) {
        this.logger.warn({
          event: 'deposit_reconciliation_failed',
          code:
            error instanceof Error && 'code' in error ? error.code : undefined,
        });
      }
      await wait(2000, undefined, { signal }).catch((error: unknown) => {
        if (!signal.aborted) throw error;
      });
    }
  }

  // A single statement commits the operation, step and delivery together.
  // Even a reverted operation requires review instead of a second automatic mint.
  async enqueuePending(): Promise<number> {
    const result = await this.pool.query(`
      WITH pending AS (
        SELECT d.id,d.amount_base,d.holder_id FROM thb_deposit d
        JOIN deposit_verification v ON v.deposit_id=d.id AND v.rejection IS NULL
        WHERE d.provider='manual' AND d.status='CONFIRMED'
          AND NOT EXISTS (SELECT FROM thb_mint WHERE deposit_id=d.id)
          AND NOT EXISTS (SELECT FROM operation WHERE kind='THB_MINT' AND subject_id=d.id)
        ORDER BY d.confirmed_at,d.id LIMIT 100 FOR UPDATE OF d SKIP LOCKED
      ), jobs AS (
        INSERT INTO operation(id,actor_scope,kind,subject_id,payload)
        SELECT 'op_' || gen_random_uuid(), 'system:deposits', 'THB_MINT', id,
               json_build_object('depositId',id) FROM pending
        ON CONFLICT DO NOTHING RETURNING id,payload,subject_id
      ), reservations AS (
        INSERT INTO thb_mint(deposit_id,operation_id,amount_base,to_account,to_account_id)
        SELECT p.id,j.id,p.amount_base,'MERCHANT_THB','MERCHANT_THB:' || p.holder_id
          FROM jobs j JOIN pending p ON p.id=j.subject_id
      ), steps AS (
        INSERT INTO operation_step(id,operation_id,step_index,name)
        SELECT 'st_' || gen_random_uuid(),id,1,'mint' FROM jobs
      )
      INSERT INTO outbox(id,operation_id,topic,payload)
      SELECT 'obx_' || gen_random_uuid(),id,'thb.mint.v1',payload FROM jobs
    `);
    return result.rowCount ?? 0;
  }
}
