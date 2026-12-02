import { PoolClient } from 'pg';

export async function readFinalityDepth(client: Pick<PoolClient, 'query'>) {
  const { rows } = await client.query<{ depth: number | null }>(
    'SELECT f_finality_depth(transaction_timestamp()) AS depth',
  );
  return rows[0].depth;
}
