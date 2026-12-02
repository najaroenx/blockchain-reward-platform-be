import { PoolClient } from 'pg';
import { ChainBlock, ChainChanged, ChainReader } from '../reader/chain-reader';

export async function canonicalHash(client: PoolClient, block: number) {
  const { rows } = await client.query<{ block_hash: string }>(
    'SELECT block_hash FROM raw_block WHERE block_number = $1 AND orphaned_at IS NULL',
    [block],
  );
  const hash = rows[0]?.block_hash;
  if (!hash) throw new ChainChanged('Indexed canonical history has a gap');
  return hash;
}

export async function findForkBlock(
  client: PoolClient,
  chain: ChainReader,
  start: number,
  tip: ChainBlock,
  signal: AbortSignal,
): Promise<number> {
  let firstChanged = start;
  const anchor = await chain.block(start, signal);
  if (anchor.hash === (await canonicalHash(client, start))) {
    let lastShared = start;
    let lastSharedHash = anchor.hash;
    firstChanged = tip.number;

    // A block hash commits to its ancestry, so shared hashes form a prefix.
    while (firstChanged - lastShared > 1) {
      const middle = lastShared + Math.floor((firstChanged - lastShared) / 2);
      const current = await chain.block(middle, signal);
      if (current.hash === (await canonicalHash(client, middle))) {
        lastShared = middle;
        lastSharedHash = current.hash;
      } else {
        firstChanged = middle;
      }
    }

    const fork = await chain.block(firstChanged, signal);
    if (
      fork.parentHash !== lastSharedHash ||
      fork.hash === (await canonicalHash(client, firstChanged))
    ) {
      throw new ChainChanged('RPC branch changed while finding the fork');
    }
  }

  if ((await chain.block(tip.number, signal)).hash !== tip.hash) {
    throw new ChainChanged('RPC tip changed while finding the fork');
  }
  return firstChanged;
}
