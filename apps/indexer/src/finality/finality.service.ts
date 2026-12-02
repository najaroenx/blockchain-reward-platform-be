import { Injectable } from '@nestjs/common';
import { PoolClient } from 'pg';
import { readFinalityDepth } from '../../../../libs/config/src/finality';
import { assertIndexerLease, indexerTransaction } from '../reader/lease';

@Injectable()
export class FinalityService {
  async finalize(client: PoolClient, owner: string) {
    return indexerTransaction(client, owner, async () => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('indexer'))");
      const depth = await readFinalityDepth(client);
      if (depth === null) return { depth, events: 0, operations: 0 };

      const { rows: marked } = await client.query<{ events: number }>(
        'SELECT f_mark_finalized() AS events',
      );
      const { rows: finalized } = await client.query<{ operations: number }>(
        'SELECT f_finalize_coupon_type_operations(100) AS operations',
      );
      const events = marked[0].events;
      const operations = finalized[0].operations;
      if (events || operations) await assertIndexerLease(client, owner);
      return { depth, events, operations };
    });
  }
}
