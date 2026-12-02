import { PoolClient } from 'pg';
import { ContractAbi, decodeLog } from '../decode/decode';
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
  deployment: { address: string; abi?: ContractAbi },
): Promise<void> {
  const last = batch[batch.length - 1]?.block;
  if (!last && !deployment.abi) return;
  await indexerTransaction(client, owner, async () => {
    const decoded = deployment.abi
      ? await decodeStoredLogs(
          client,
          cursor,
          deployment.address,
          deployment.abi,
        )
      : 0;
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
        const event = deployment.abi
          ? decodeLog(deployment.abi, log.topics, log.data)
          : undefined;
        const result = await client.query(
          `INSERT INTO chain_event (id, block_number, block_hash, tx_hash, log_index,
                                    address, topic0, topics, data, block_timestamp,
                                    event_name, args, decode_status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8::json,$9,$10,$11,$12::json,$13)
           ON CONFLICT (tx_hash, log_index) WHERE orphaned_at IS NULL DO NOTHING`,
          [
            `ce_${block.hash.slice(2)}_${log.transactionHash.slice(2)}_${
              log.logIndex
            }`,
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
            event?.name ?? 'UNKNOWN',
            event?.args ? JSON.stringify(event.args) : null,
            event?.status ?? 'UNPROCESSED',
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

    if (!last) {
      if (decoded) {
        const active = await client.query(
          `SELECT 1 FROM indexer_cursor WHERE id = 'main'
           AND lease_owner = $1 AND lease_until > clock_timestamp()`,
          [owner],
        );
        if (active.rowCount !== 1) throw new IndexerLeaseLost();
      }
      return;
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

async function decodeStoredLogs(
  client: PoolClient,
  cursor: IndexerCursor,
  address: string,
  abi: ContractAbi,
): Promise<number> {
  // Reader-only deployments may already have stored raw logs below the cursor.
  const { rows } = await client.query<{
    id: string;
    topics: string[];
    data: Buffer;
  }>(
    `SELECT id, topics, data FROM chain_event
     WHERE address = $1 AND block_number <= $2 AND decode_status = 'UNPROCESSED'
       AND event_name = 'UNKNOWN' AND orphaned_at IS NULL AND applied_at IS NULL
     ORDER BY block_number, log_index
     LIMIT 100 FOR UPDATE`,
    [address, cursor.block],
  );
  for (const row of rows) {
    const event = decodeLog(abi, row.topics, '0x' + row.data.toString('hex'));
    await client.query(
      `UPDATE chain_event SET event_name = $1, args = $2::json, decode_status = $3
       WHERE id = $4`,
      [
        event.name,
        event.args ? JSON.stringify(event.args) : null,
        event.status,
        row.id,
      ],
    );
  }
  return rows.length;
}
