import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { Client, escapeIdentifier } from 'pg';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { postgresDataSourceOptions } from '../../../libs/database/src/postgres-data-source-options';
import accounts = require('../../../tests/fixtures/accounts.json');
import { AppModule } from '../src/app.module';

const adminUrl = process.env.TEST_STACK_POSTGRES_URL;
const postgresSuite = adminUrl ? describe : describe.skip;
const marker = 'blockchain-reward-platform: BE-0006 NestJS demo seed';
const root = resolve(__dirname, '../../..');

postgresSuite('Stack regression (local disposable PostgreSQL)', () => {
  const suffix = randomUUID().replace(/-/g, '');
  const seededName = `stack_seed_${suffix}`;
  const unownedName = `stack_unowned_${suffix}`;
  const savedEnvironment = { ...process.env };
  let admin: Client;
  let app: INestApplication;
  let migrations: DataSource;
  let seededUrl: string;
  let adminConnected = false;
  let createdUnowned = false;
  let seedAttempted = false;

  function runSeed(name: string, reset = false) {
    const result = spawnSync(
      process.execPath,
      [
        '-r',
        'ts-node/register',
        '-r',
        'tsconfig-paths/register',
        'scripts/seed.ts',
        '--database',
        name,
        ...(reset ? ['--reset'] : []),
      ],
      {
        cwd: root,
        encoding: 'utf8',
        timeout: 120_000,
        env: {
          ...process.env,
          APP_ENV: 'test',
          TEST_POSTGRES_URL: adminUrl,
        },
      },
    );
    if (result.error) throw result.error;
    return result;
  }

  function targetUrl(name: string): string {
    const url = new URL(adminUrl);
    url.pathname = `/${name}`;
    return url.toString();
  }

  beforeAll(async () => {
    const url = new URL(adminUrl);
    if (
      !['postgres:', 'postgresql:'].includes(url.protocol) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      !url.pathname.slice(1) ||
      url.search ||
      url.hash
    ) {
      throw new Error(
        'TEST_STACK_POSTGRES_URL must be a local disposable PostgreSQL URL without query parameters.',
      );
    }
    admin = new Client({
      connectionString: adminUrl,
      connectionTimeoutMillis: 3000,
    });
    await admin.connect();
    adminConnected = true;
    const existing = await admin.query(
      'SELECT datname FROM pg_database WHERE datname = ANY($1)',
      [[seededName, unownedName]],
    );
    if (existing.rowCount) throw new Error('Test database name collision');

    seedAttempted = true;
    const first = runSeed(seededName);
    if (first.status !== 0) {
      throw new Error(`Seed failed: ${first.stderr || first.stdout}`);
    }
    expect(first.status).toBe(0);
    expect(first.stdout).toContain(`Seeded: ${seededName}`);
    seededUrl = targetUrl(seededName);
    migrations = new DataSource({
      ...postgresDataSourceOptions(seededUrl),
      installExtensions: false,
    });
    await migrations.initialize();
  }, 180_000);

  afterAll(async () => {
    try {
      await app?.close();
      if (migrations?.isInitialized) await migrations.destroy();
      if (adminConnected) {
        try {
          if (createdUnowned) {
            await admin.query(`DROP DATABASE ${escapeIdentifier(unownedName)}`);
          }
          if (seedAttempted) {
            const result = await admin.query<{ marker: string | null }>(
              `SELECT shobj_description(oid, 'pg_database') AS marker
               FROM pg_database WHERE datname = $1`,
              [seededName],
            );
            if (result.rows[0]?.marker === marker) {
              await admin.query(
                `DROP DATABASE ${escapeIdentifier(seededName)}`,
              );
            } else if (result.rows.length) {
              throw new Error(
                `Leaving unmarked test database ${seededName} untouched.`,
              );
            }
          }
        } finally {
          await admin.end();
        }
      }
    } finally {
      process.env = savedEnvironment;
    }
  }, 30_000);

  it('seeds fixtures and preserves existing data on a normal rerun', async () => {
    const rows = await migrations.query(
      `SELECT m.status, a.email, w.status AS wallet_status
       FROM merchant m JOIN merchant_admin a ON a.merchant_id = m.id
       JOIN wallet w ON w.owner_id = m.id AND w.owner_kind = 'MERCHANT'
       WHERE m.id = $1`,
      [accounts.merchants[0].id],
    );
    expect(rows).toEqual([
      {
        status: 'ACTIVE',
        email: accounts.merchants[0].admin.email,
        wallet_status: 'LIVE',
      },
    ]);
    expect(
      await migrations.query(
        `SELECT
           (SELECT count(*)::int FROM merchant WHERE id = ANY($1)) AS merchants,
           (SELECT count(*)::int FROM customer WHERE id = ANY($2)) AS customers,
           (SELECT count(*)::int FROM point_type WHERE id = $3) AS points,
           (SELECT count(*)::int FROM coupon_type WHERE id = $4) AS coupons,
           (SELECT count(*)::int FROM signer WHERE address = $5 AND NOT enabled) AS signers`,
        [
          accounts.merchants.map((merchant) => merchant.id),
          accounts.customers.map((customer) => customer.id),
          accounts.pointType.id,
          accounts.couponDraft.id,
          accounts.merchants[0].wallet.address,
        ],
      ),
    ).toEqual([
      { merchants: 2, customers: 2, points: 1, coupons: 1, signers: 1 },
    ]);
    await migrations.query('CREATE TABLE stack_rerun_sentinel (value text)');
    await migrations.query(
      "INSERT INTO stack_rerun_sentinel VALUES ('retained')",
    );
    const again = runSeed(seededName);
    expect(again.status).toBe(0);
    expect(again.stdout).toContain(`Already seeded: ${seededName}`);
    expect(
      await migrations.query('SELECT value FROM stack_rerun_sentinel'),
    ).toEqual([{ value: 'retained' }]);
    const fixtures = await migrations.query(
      'SELECT id FROM outbox WHERE id = $1',
      [accounts.pointType.outboxId],
    );
    expect(fixtures).toHaveLength(1);
  }, 150_000);

  it('refuses both seed and reset of an unmarked database without changing it', async () => {
    await admin.query(
      `CREATE DATABASE ${escapeIdentifier(unownedName)} TEMPLATE template0`,
    );
    createdUnowned = true;
    const unowned = new Client({ connectionString: targetUrl(unownedName) });
    await unowned.connect();
    try {
      await unowned.query(
        'CREATE TABLE interrupted_creation_sentinel (value text)',
      );
      await unowned.query(
        "INSERT INTO interrupted_creation_sentinel VALUES ('retained')",
      );
      for (const reset of [false, true]) {
        const result = runSeed(unownedName, reset);
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain(
          'does not belong to the NestJS seed script',
        );
        expect(
          (
            await unowned.query(
              'SELECT value FROM interrupted_creation_sentinel',
            )
          ).rows,
        ).toEqual([{ value: 'retained' }]);
        const ownership = await admin.query<{ marker: string | null }>(
          `SELECT shobj_description(oid, 'pg_database') AS marker
           FROM pg_database WHERE datname = $1`,
          [unownedName],
        );
        expect(ownership.rows).toEqual([{ marker: null }]);
      }
    } finally {
      await unowned.end();
    }
  }, 150_000);

  it('accepts refreshed merchant tokens and safely reverts migration 0027', async () => {
    process.env = {
      ...savedEnvironment,
      DATABASE_URL: seededUrl,
      APP_ENV: 'test',
      POINT_TYPE_ADMISSION_ENABLED: 'true',
      AUTH_ACCESS_TOKEN_TTL_SECONDS: '3600',
      AUTH_SIGNING_PRIVATE_KEY_PEM: generateKeyPairSync('ec', {
        namedCurve: 'P-256',
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' },
      }).privateKey,
    };
    delete process.env.KMS_KEY_ARN;
    delete process.env.KMS_REGION;
    delete process.env.COUPON_JWT_PUBLIC_KEY_FILE;
    delete process.env.COUPON_JWT_ISSUER;
    delete process.env.COUPON_JWT_AUDIENCE;
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = module.createNestApplication({ logger: false });
    // One IPv4 listener: supertest would otherwise bind a new port per request.
    await app.listen(0, '127.0.0.1');

    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({
        email: accounts.merchants[0].admin.email,
        password: accounts.merchants[0].admin.password,
      })
      .expect(200);
    const cookie = (login.headers['set-cookie'] as unknown as string[]).find(
      (value) => value.startsWith('refresh_token='),
    );
    expect(cookie).toBeDefined();
    const refreshed = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Cookie', cookie.split(';')[0])
      .expect(200);
    for (const response of [login, refreshed]) {
      expect(response.body.expiresIn).toBe(3600);
      const payload = JSON.parse(
        Buffer.from(
          response.body.accessToken.split('.')[1],
          'base64url',
        ).toString(),
      );
      expect(payload.exp - payload.iat).toBe(3600);
      expect(payload.merchantId).toBe(accounts.merchants[0].id);
    }
    const authorization = `Bearer ${refreshed.body.accessToken}`;
    await request(app.getHttpServer())
      .get('/v1/coupon-types')
      .set('Authorization', `Bearer ${login.body.accessToken}`)
      .expect(401);
    await request(app.getHttpServer())
      .get('/v1/coupon-types')
      .set('Authorization', authorization)
      .expect(200);
    const accepted = await request(app.getHttpServer())
      .post('/api/v1/point-types')
      .set('Authorization', authorization)
      .set('Idempotency-Key', randomUUID())
      .send({
        name: 'Regression Points',
        symbol: 'REG',
        decimals: 18,
        business: { model: 2, lotPolicy: 'FEFO_ONLY' },
      })
      .expect(202);
    expect(accepted.body.status).toBe('REQUESTED');
    await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Authorization', authorization)
      .expect(204);
    await request(app.getHttpServer())
      .get('/v1/coupon-types')
      .set('Authorization', authorization)
      .expect(401);

    await migrations.query(
      'UPDATE point_type SET business_model = NULL, lot_policy = NULL WHERE id = $1',
      [accepted.body.pointTypeId],
    );
    const snapshot = () =>
      migrations.query(
        `SELECT to_jsonb(p) AS point_type, to_jsonb(o) AS operation,
                to_jsonb(b) AS outbox, to_jsonb(k) AS idempotency_key,
                to_jsonb(s) AS step, to_jsonb(e) AS event
         FROM point_type p JOIN operation o ON o.subject_id = p.id
         JOIN outbox b ON b.operation_id = o.id
         JOIN idempotency_key k ON k.operation_id = o.id
         JOIN operation_step s ON s.operation_id = o.id
         JOIN operation_event e ON e.operation_id = o.id WHERE p.id = $1 ORDER BY s.step_index`,
        [accepted.body.pointTypeId],
      );
    // Later migrations sit on top of 0027, so revert them before testing it.
    const newer = await migrations.query<{ name: string }[]>(
      `SELECT name FROM typeorm_migrations
       WHERE timestamp > (SELECT timestamp FROM typeorm_migrations WHERE name = $1)`,
      ['PointTypeDraftBusiness1732600000027'],
    );
    for (let i = 0; i < newer.length; i += 1) {
      await migrations.undoLastMigration();
    }

    const before = await snapshot();
    expect(before).toHaveLength(2);
    await expect(migrations.undoLastMigration()).rejects.toThrow(
      /Cannot revert migration 0027: point type drafts without business configuration exist/,
    );
    expect(await snapshot()).toEqual(before);
    expect(
      await migrations.query(
        `SELECT is_nullable FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'point_type'
           AND column_name = 'business_model'`,
      ),
    ).toEqual([{ is_nullable: 'YES' }]);
    expect(
      await migrations.query(
        `SELECT name FROM typeorm_migrations WHERE name = $1`,
        ['PointTypeDraftBusiness1732600000027'],
      ),
    ).toHaveLength(1);
    await migrations.query(
      `UPDATE point_type SET business_model = 2, lot_policy = 'FEFO_ONLY' WHERE id = $1`,
      [accepted.body.pointTypeId],
    );
    await migrations.undoLastMigration();
    expect(
      await migrations.query(
        `SELECT name FROM typeorm_migrations WHERE name = $1`,
        ['PointTypeDraftBusiness1732600000027'],
      ),
    ).toHaveLength(0);
    expect(await snapshot()).toHaveLength(2);
    expect(await migrations.runMigrations()).toHaveLength(newer.length + 1);
  }, 180_000);
});
