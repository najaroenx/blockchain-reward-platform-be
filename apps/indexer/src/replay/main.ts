import { config } from 'dotenv';
import { parseArgs } from 'node:util';
import { Client, DatabaseError } from 'pg';
import { ReplayBusy } from './lock';
import { replayProjections } from './replay.service';

config({ quiet: true });

const usage =
  'npm run indexer:replay -- [--from-block <block>] [--to-block <block>]';

function block(value: string | undefined) {
  if (value === undefined) return undefined;
  if (
    !/^\d+$/.test(value) ||
    value.length > 19 ||
    BigInt(value) > 9223372036854775807n
  ) {
    throw new Error(
      'Block numbers must be nonnegative PostgreSQL bigint values.',
    );
  }
  return value;
}

async function main() {
  const { values } = parseArgs({
    options: {
      'from-block': { type: 'string' },
      'to-block': { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    process.stdout.write(usage + '\n');
    return;
  }
  const fromBlock = block(values['from-block']);
  const toBlock = block(values['to-block']);
  if (fromBlock && toBlock && BigInt(fromBlock) > BigInt(toBlock)) {
    throw new Error('The start block must be at or below the end block.');
  }
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is required.');

  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 3_000,
  });
  try {
    await client.connect();
    const result = await replayProjections(client, { fromBlock, toBlock });
    process.stdout.write(JSON.stringify(result) + '\n');
  } finally {
    await client.end();
  }
}

void main().catch((error: unknown) => {
  if (error instanceof ReplayBusy) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 75;
    return;
  }
  if (error instanceof DatabaseError) {
    const reason = error.constraint ?? error.code;
    const message =
      reason === 'replay_range_invalid'
        ? error.message
        : `Replay transaction failed (${reason}).`;
    process.stderr.write(message + '\n');
  } else {
    process.stderr.write(
      (error instanceof Error ? error.message : 'Replay failed.') + '\n',
    );
  }
  process.exitCode = 1;
});
