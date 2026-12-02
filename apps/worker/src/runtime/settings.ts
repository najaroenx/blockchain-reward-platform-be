export class WorkerSettings {
  constructor(readonly databaseUrl: string, readonly leaseMs: number) {}

  static fromEnvironment(env: NodeJS.ProcessEnv): WorkerSettings {
    let protocol: string;
    try {
      protocol = new URL(env.DATABASE_URL ?? '').protocol;
    } catch {
      throw new Error('Worker requires a PostgreSQL DATABASE_URL.');
    }
    if (protocol !== 'postgres:' && protocol !== 'postgresql:') {
      throw new Error('Worker requires a PostgreSQL DATABASE_URL.');
    }
    const leaseSeconds = Number(env.WORKER_LEASE_SECONDS ?? '30');
    if (
      !Number.isSafeInteger(leaseSeconds) ||
      leaseSeconds < 1 ||
      leaseSeconds > 2_147_483_647
    ) {
      throw new Error(
        'WORKER_LEASE_SECONDS must be a positive whole number of seconds.',
      );
    }
    return new WorkerSettings(env.DATABASE_URL, leaseSeconds * 1000);
  }
}
