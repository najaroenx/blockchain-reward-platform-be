import { performance } from 'node:perf_hooks';
import { PoolClient } from 'pg';
import { withReplayLock } from './lock';

export interface ReplayRange {
  fromBlock?: string;
  toBlock?: string;
}

interface ReplayResult {
  from_block: string;
  to_block: string;
  events: number;
  coupon_types: number;
}

export async function replayProjections(
  client: Pick<PoolClient, 'query'>,
  range: ReplayRange = {},
) {
  return withReplayLock(client, async () => {
    const started = performance.now();
    const { rows } = await client.query<ReplayResult>(
      'SELECT * FROM f_replay_projection_range($1::bigint, $2::bigint)',
      [range.fromBlock ?? null, range.toBlock ?? null],
    );
    const result = rows[0];
    return {
      fromBlock: result.from_block,
      toBlock: result.to_block,
      events: result.events,
      couponTypes: result.coupon_types,
      durationMs: Math.round(performance.now() - started),
    };
  });
}
