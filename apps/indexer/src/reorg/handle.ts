import { PoolClient } from 'pg';
import { assertIndexerLease, indexerTransaction } from '../reader/lease';

interface Reorg {
  id: string;
  outcome: 'ROLLED_BACK' | 'MANUAL_REVIEW';
}

export async function handleReorg(
  client: PoolClient,
  owner: string,
  forkBlock: number,
): Promise<Reorg> {
  return indexerTransaction(client, owner, async () => {
    const handled = await client.query<{ id: string }>(
      'SELECT f_handle_reorg($1, $2) AS id',
      [forkBlock, owner],
    );
    const { rows } = await client.query<Reorg>(
      'SELECT id, outcome FROM reorg_log WHERE id = $1',
      [handled.rows[0].id],
    );
    const result = rows[0];
    if (result.outcome === 'MANUAL_REVIEW') {
      await client.query(
        "UPDATE indexer_cursor SET review_reorg_id = $1 WHERE id = 'main'",
        [result.id],
      );
    }
    await assertIndexerLease(client, owner);
    return result;
  });
}
