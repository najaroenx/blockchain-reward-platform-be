import { DatabaseError, PoolClient } from 'pg';
import { assertIndexerLease, indexerTransaction } from '../reader/lease';

export class ProjectorRejected extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

export async function applyDecodedEvents(
  client: PoolClient,
  owner: string,
): Promise<number> {
  try {
    return await indexerTransaction(client, owner, async () => {
      const { rows } = await client.query<{ applied: number }>(
        'SELECT f_apply_decoded_pending(100) AS applied',
      );
      const applied = rows[0].applied;
      if (applied > 0) await assertIndexerLease(client, owner);
      return applied;
    });
  } catch (error: unknown) {
    if (
      error instanceof DatabaseError &&
      error.constraint?.startsWith('projector_')
    ) {
      throw new ProjectorRejected(error.constraint);
    }
    throw error;
  }
}
