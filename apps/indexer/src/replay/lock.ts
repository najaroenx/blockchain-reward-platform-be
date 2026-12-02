import { PoolClient } from 'pg';

export class ReplayBusy extends Error {
  constructor() {
    super('Indexer or another replay is holding the projection lock.');
  }
}

export async function withReplayLock<T>(
  client: Pick<PoolClient, 'query'>,
  replay: () => Promise<T>,
): Promise<T> {
  const { rows } = await client.query<{ locked: boolean }>(
    "SELECT pg_try_advisory_lock(hashtext('indexer')) AS locked",
  );
  if (!rows[0].locked) throw new ReplayBusy();

  try {
    return await replay();
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext('indexer'))");
  }
}
