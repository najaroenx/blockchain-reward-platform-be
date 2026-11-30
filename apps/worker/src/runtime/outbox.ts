export interface ClaimedJob {
  readonly outboxId: string;
  readonly operationId: string;
  readonly kind: string;
  readonly topic: string;
  readonly payload: unknown;
  readonly leaseId: string;
  readonly attempt: number;
}

export interface WorkerTransaction {
  query(
    statement: string,
    parameters?: readonly unknown[],
  ): Promise<readonly Record<string, unknown>[]>;
}

export type OperationHandler = (
  connection: WorkerTransaction,
  job: ClaimedJob,
) => Promise<void>;

export class LeaseLost extends Error {}

export abstract class OutboxRepository {
  abstract claim(
    kinds: readonly string[],
    workerId: string,
    leaseMs: number,
  ): Promise<ClaimedJob | undefined>;
  abstract renew(job: ClaimedJob, leaseMs: number): Promise<boolean>;
  abstract execute(job: ClaimedJob, handler: OperationHandler): Promise<void>;
  abstract retry(
    job: ClaimedJob,
    delayMs: number,
    errorType: string,
  ): Promise<boolean>;
}
