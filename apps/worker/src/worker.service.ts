import {
  BeforeApplicationShutdown,
  Injectable,
  Logger,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { HandlerRegistry } from './runtime/handler.registry';
import { ClaimedJob, LeaseLost, OutboxRepository } from './runtime/outbox';
import { WorkerSettings } from './runtime/settings';

@Injectable()
export class WorkerService
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger(WorkerService.name);
  private readonly workerId = randomUUID();
  private readonly stop = new AbortController();
  private running: Promise<void> | undefined;

  constructor(
    private readonly outbox: OutboxRepository,
    private readonly handlers: HandlerRegistry,
    private readonly settings: WorkerSettings,
  ) {}

  onApplicationBootstrap(): void {
    this.logger.log({
      event: 'worker_started',
      workerId: this.workerId,
      kinds: this.handlers.kinds,
      leaseMs: this.settings.leaseMs,
    });
    this.running = this.run();
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.stop.abort();
    await this.running;
    this.logger.log({ event: 'worker_stopped', workerId: this.workerId });
  }

  private async run(): Promise<void> {
    while (!this.stop.signal.aborted) {
      try {
        const job = await this.outbox.claim(
          this.handlers.kinds,
          this.workerId,
          this.settings.leaseMs,
        );
        if (job) {
          await this.execute(job);
          continue;
        }
      } catch {
        this.logger.warn({
          event: 'worker_poll_failed',
          workerId: this.workerId,
        });
      }
      await pause(250, this.stop.signal);
    }
  }

  private async execute(job: ClaimedJob): Promise<void> {
    const fields = this.jobFields(job);
    this.logger.log({ event: 'worker_job_claimed', ...fields });
    const done = new AbortController();
    const heartbeat = this.renewUntilDone(job, done.signal);
    try {
      await this.outbox.execute(job, this.handlers.get(job.kind));
      this.logger.log({ event: 'worker_job_completed', ...fields });
    } catch (error: unknown) {
      if (error instanceof LeaseLost) {
        this.logger.warn({ event: 'worker_lease_lost', ...fields });
      } else {
        // The handler transaction rolled back before the retry is written.
        const name =
          error instanceof Error ? error.constructor.name : 'HandlerError';
        const errorType = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(name)
          ? name
          : 'HandlerError';
        const delayMs = Math.min(
          60_000,
          1000 * 2 ** Math.min(job.attempt - 1, 6),
        );
        const scheduled = await this.outbox.retry(job, delayMs, errorType);
        if (scheduled) {
          this.logger.warn({
            event: 'worker_retry_scheduled',
            ...fields,
            delayMs,
            errorType,
          });
        } else {
          this.logger.warn({ event: 'worker_lease_lost', ...fields });
        }
      }
    } finally {
      done.abort();
      await heartbeat;
    }
  }

  private async renewUntilDone(
    job: ClaimedJob,
    done: AbortSignal,
  ): Promise<void> {
    try {
      const interval = Math.min(this.settings.leaseMs / 3, 2_147_483_647);
      while (await pause(interval, done)) {
        if (!(await this.outbox.renew(job, this.settings.leaseMs))) return;
      }
    } catch {
      this.logger.warn({
        event: 'worker_lease_renewal_failed',
        ...this.jobFields(job),
      });
    }
  }

  private jobFields(job: ClaimedJob) {
    return {
      workerId: this.workerId,
      operationId: job.operationId,
      outboxId: job.outboxId,
      kind: job.kind,
      attempt: job.attempt,
    };
  }
}

async function pause(
  milliseconds: number,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    await wait(milliseconds, undefined, { signal });
    return !signal.aborted;
  } catch (error: unknown) {
    if (!signal.aborted) throw error;
    return false;
  }
}
