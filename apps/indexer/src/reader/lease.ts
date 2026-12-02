import {
  Inject,
  Injectable,
  Logger,
  OnApplicationShutdown,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { address, hash, INDEXER_SETTINGS, IndexerSettings } from './settings';

const cursorRow = z.object({
  last_block: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.number().int().nonnegative()),
  last_block_hash: hash.nullable(),
  contract_address: address.nullable(),
  review_reorg_id: z.string().nullable(),
});

export interface IndexerCursor {
  readonly block: number;
  readonly hash: string | null;
}

export class IndexerLeaseLost extends Error {}

export async function assertIndexerLease(client: PoolClient, owner: string) {
  const active = await client.query(
    `SELECT 1 FROM indexer_cursor WHERE id = 'main'
     AND lease_owner = $1 AND lease_until > clock_timestamp()`,
    [owner],
  );
  if (active.rowCount !== 1) throw new IndexerLeaseLost();
}

export async function indexerTransaction<T>(
  client: PoolClient,
  owner: string,
  action: () => Promise<T>,
): Promise<T> {
  await client.query('BEGIN');
  try {
    await client.query("SELECT set_config('app.indexer_owner', $1, true)", [
      owner,
    ]);
    const result = await action();
    await client.query('COMMIT');
    return result;
  } catch (error: unknown) {
    await client.query('ROLLBACK');
    throw error;
  }
}

@Injectable()
export class IndexerLease implements OnApplicationShutdown {
  private readonly pool: Pool;
  private readonly logger = new Logger(IndexerLease.name);
  readonly owner = randomUUID();

  constructor(
    @Inject(INDEXER_SETTINGS) private readonly settings: IndexerSettings,
  ) {
    this.pool = new Pool({
      connectionString: settings.DATABASE_URL,
      max: 1,
      connectionTimeoutMillis: 3_000,
      statement_timeout: 5_000,
      idle_in_transaction_session_timeout: 5_000,
      // End a stalled lock holder's session when it stops talking to PostgreSQL.
      options: `-c idle_session_timeout=${
        settings.INDEXER_LEASE_SECONDS * 1_000
      }`,
    });
    this.pool.on('error', () =>
      this.logger.warn({ event: 'indexer_database_connection_lost' }),
    );
  }

  async withCursor<T>(
    read: (client: PoolClient, cursor: IndexerCursor) => Promise<T>,
  ): Promise<T | undefined> {
    const client = await this.pool.connect();
    let locked = false;
    let leased = false;
    let discard = false;
    const connectionLost = () => {
      discard = true;
    };
    client.on('error', connectionLost);
    try {
      const result = await client.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_lock(hashtext('indexer')) AS locked",
      );
      locked = result.rows[0]?.locked === true;
      if (!locked) return undefined;
      const cursor = await this.claim(client);
      leased = cursor !== undefined;
      if (!cursor) return undefined;
      return await read(client, cursor);
    } finally {
      try {
        if (leased && !discard) {
          await indexerTransaction(client, this.owner, async () => {
            await client.query(
              "UPDATE indexer_cursor SET lease_owner = NULL, lease_until = NULL WHERE id = 'main' AND lease_owner = $1",
              [this.owner],
            );
          });
        }
        if (locked && !discard) {
          await client.query("SELECT pg_advisory_unlock(hashtext('indexer'))");
        }
      } catch {
        discard = true;
        this.logger.warn({ event: 'indexer_lease_release_failed' });
      } finally {
        client.removeListener('error', connectionLost);
        client.release(discard);
      }
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }

  private claim(client: PoolClient): Promise<IndexerCursor | undefined> {
    const contract = this.settings.INDEXER_CONTRACT_ADDRESS;
    return indexerTransaction(client, this.owner, async () => {
      await client.query(
        `INSERT INTO indexer_cursor (id, last_block, contract_address)
         VALUES ('main', 0, $1) ON CONFLICT (id) DO NOTHING`,
        [contract],
      );
      const state = await client.query(
        "SELECT last_block::text, last_block_hash, contract_address, review_reorg_id FROM indexer_cursor WHERE id = 'main' FOR UPDATE",
      );
      const row = cursorRow.parse(state.rows[0]);
      if (row.review_reorg_id !== null) return undefined;
      if (
        row.contract_address !== contract &&
        (row.contract_address !== null || row.last_block > 0)
      ) {
        throw new Error(
          'Stored Indexer cursor belongs to a different deployment',
        );
      }
      const claim = await client.query(
        `UPDATE indexer_cursor
            SET lease_owner = $1,
                lease_until = clock_timestamp() + $2::integer * interval '1 second',
                updated_at = clock_timestamp(), contract_address = $3
          WHERE id = 'main' AND (lease_owner IS NULL OR lease_until <= now())`,
        [this.owner, this.settings.INDEXER_LEASE_SECONDS, contract],
      );
      if (claim.rowCount !== 1) return undefined;
      return { block: row.last_block, hash: row.last_block_hash };
    });
  }
}
