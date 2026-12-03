import 'dotenv/config';
import { parseArgs } from 'node:util';
import { Client, escapeIdentifier, escapeLiteral } from 'pg';
import { DataSource } from 'typeorm';
import { postgresDataSourceOptions } from '../libs/database/src/postgres-data-source-options';
import { seedDemoRows } from './seed-demo-rows';

const databaseMarker = 'blockchain-reward-platform: BE-0006 NestJS demo seed';
const usage = 'Usage: npm run seed -- [--database reward_seed] [--reset]';
const reservedDatabases = new Set(['postgres', 'template0', 'template1']);

class SeedError extends Error {}

function readOptions() {
  try {
    return parseArgs({
      options: {
        database: { type: 'string', default: 'reward_seed' },
        reset: { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
      },
    }).values;
  } catch {
    throw new SeedError(usage);
  }
}

function testPostgresUrl(): URL {
  try {
    const url = new URL(process.env.TEST_POSTGRES_URL ?? '');
    if (
      ['postgres:', 'postgresql:'].includes(url.protocol) &&
      url.hostname &&
      url.pathname.length > 1
    ) {
      return url;
    }
  } catch {
    // URL parsing errors can include the connection string.
  }
  throw new SeedError(
    'Set TEST_POSTGRES_URL to a PostgreSQL test URL with a host and database.',
  );
}

async function seedDatabase(
  adminUrl: URL,
  name: string,
  reset: boolean,
): Promise<string> {
  const admin = new Client({
    connectionString: adminUrl.toString(),
    connectionTimeoutMillis: 3000,
  });
  await admin.connect();
  try {
    const current = await admin.query<{ name: string }>(
      'SELECT current_database() AS name',
    );
    if (current.rows[0].name === name) {
      throw new SeedError(
        'Choose a demo database distinct from the test admin database.',
      );
    }

    await admin.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [
      `reward-demo-database:${name}`,
    ]);
    const existingResult = await admin.query<{ marker: string | null }>(
      `SELECT shobj_description(oid, 'pg_database') AS marker
       FROM pg_database WHERE datname = $1`,
      [name],
    );
    const existing = existingResult.rows[0];
    if (existing && existing.marker !== databaseMarker) {
      throw new SeedError(
        'The target database does not belong to the NestJS seed script.',
      );
    }

    const identifier = escapeIdentifier(name);
    if (existing && reset) {
      await admin.query(`DROP DATABASE ${identifier}`);
    }
    if (!existing || reset) {
      await admin.query(`CREATE DATABASE ${identifier} TEMPLATE template0`);
      await admin.query(
        `COMMENT ON DATABASE ${identifier} IS ${escapeLiteral(databaseMarker)}`,
      );
    }

    const targetUrl = new URL(adminUrl);
    targetUrl.pathname = `/${name}`;
    const dataSource = new DataSource({
      ...postgresDataSourceOptions(targetUrl.toString()),
      connectTimeoutMS: 3000,
      installExtensions: false,
    });
    await dataSource.initialize();
    try {
      const [target] = await dataSource.query<
        { name: string; marker: string | null }[]
      >(
        `SELECT datname AS name, shobj_description(oid, 'pg_database') AS marker
         FROM pg_database WHERE datname = current_database()`,
      );
      if (target.name !== name || target.marker !== databaseMarker) {
        throw new SeedError(
          'The target connection did not open the requested demo database.',
        );
      }
      await dataSource.runMigrations();
      const seeded = await dataSource.transaction(seedDemoRows);
      if (reset) {
        return 'Reset and seeded';
      }
      return seeded ? 'Seeded' : 'Already seeded';
    } finally {
      await dataSource.destroy();
    }
  } finally {
    await admin.end();
  }
}

async function main(): Promise<void> {
  const options = readOptions();
  if (options.help) {
    process.stdout.write(`${usage}\n`);
    return;
  }

  if (process.env.APP_ENV === 'production') {
    throw new SeedError(
      'Demo seeding is available for test and development environments.',
    );
  }
  const name = options.database;
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(name) || reservedDatabases.has(name)) {
    throw new SeedError(
      'Choose a PostgreSQL identifier for the demo database.',
    );
  }

  const action = await seedDatabase(testPostgresUrl(), name, options.reset);
  process.stdout.write(`${action}: ${name}\n`);
}

function describeFailure(error: unknown): string {
  if (error instanceof SeedError) {
    return error.message;
  }
  if (error instanceof Error && 'code' in error) {
    if (error.code === '55006') {
      return 'Disconnect clients from the demo database before resetting.';
    }
    if (error.code === '42501') {
      return 'The test connection lacks permission to create or manage the demo database.';
    }
    if (typeof error.code === 'string' && /^[A-Z0-9]{5}$/.test(error.code)) {
      return `PostgreSQL reported SQLSTATE ${error.code}.`;
    }
  }
  return 'Check the PostgreSQL test connection and TypeORM migrations.';
}

void main().catch((error: unknown) => {
  process.stderr.write(`Seed failed: ${describeFailure(error)}\n`);
  process.exitCode = 1;
});
