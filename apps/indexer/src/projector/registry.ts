import { DatabaseError, PoolClient } from 'pg';
import { IndexerLeaseLost, indexerTransaction } from '../reader/lease';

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
      if (applied > 0) {
        const active = await client.query(
          `SELECT 1 FROM indexer_cursor WHERE id = 'main'
           AND lease_owner = $1 AND lease_until > clock_timestamp()`,
          [owner],
        );
        if (active.rowCount !== 1) throw new IndexerLeaseLost();
      }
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
