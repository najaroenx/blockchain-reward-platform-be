import { PoolClient } from 'pg';
import { ChainBlock, ChainChanged, ChainLog } from './chain-reader';
import { IndexerCursor, IndexerLeaseLost, indexerTransaction } from './lease';

export interface BlockWithLogs {
  readonly block: ChainBlock;
  readonly logs: readonly ChainLog[];
}

export async function appendBlocks(
  client: PoolClient,
  owner: string,
  cursor: IndexerCursor,
  batch: readonly BlockWithLogs[],
): Promise<void> {
  const last = batch[batch.length - 1]?.block;
  if (!last) return;
  await indexerTransaction(client, owner, async () => {
    for (const { block, logs } of batch) {
      const time = new Date(block.timestamp * 1_000);
      await client.query(
        `INSERT INTO raw_block (block_hash, block_number, parent_hash, timestamp, tx_count)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          block.hash,
          block.number,
          block.parentHash,
          time,
          block.transactions.length,
        ],
      );
      for (const log of logs) {
        const topics = JSON.stringify(log.topics);
        const data = Buffer.from(log.data.slice(2), 'hex');
        const result = await client.query(
          `INSERT INTO chain_event (id, block_number, block_hash, tx_hash, log_index,
                                    address, topic0, topics, data, block_timestamp)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8::json,$9,$10)
           ON CONFLICT (tx_hash, log_index) DO NOTHING`,
          [
            `ce_${log.transactionHash.slice(2)}_${log.logIndex}`,
            block.number,
            block.hash,
            log.transactionHash,
            log.logIndex,
            log.address,
            // An anonymous LOG0 has an empty topics array and no topic0 in RPC.
            log.topics[0] ?? `0x${'0'.repeat(64)}`,
            topics,
            data,
            time,
          ],
        );
        if (result.rowCount === 1) continue;
        const existing = await client.query(
          `SELECT id FROM chain_event WHERE tx_hash = $1 AND log_index = $2
             AND block_hash = $3 AND address = $4 AND topics::jsonb = $5::jsonb
             AND data = $6 AND orphaned_at IS NULL`,
          [
            log.transactionHash,
            log.logIndex,
            block.hash,
            log.address,
            topics,
            data,
          ],
        );
        if (existing.rowCount !== 1)
          throw new ChainChanged('Conflicting raw log identity');
      }
    }

    const advanced = await client.query(
      `UPDATE indexer_cursor SET last_block = $1, last_block_hash = $2, updated_at = clock_timestamp()
       WHERE id = 'main' AND lease_owner = $3 AND lease_until > clock_timestamp()
         AND last_block = $4 AND last_block_hash IS NOT DISTINCT FROM $5::varchar`,
      [last.number, last.hash, owner, cursor.block, cursor.hash],
    );
    if (advanced.rowCount !== 1) throw new IndexerLeaseLost();
  });
}
