import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { formatThaiDate } from '../src/coupon-types/coupon-type.dto';

const databaseUrl = process.env.TEST_COUPON_POSTGRES_URL;
const postgresSuite = databaseUrl ? describe : describe.skip;

postgresSuite('Coupon type admission over HTTP and PostgreSQL', () => {
  let app: INestApplication;
  let pool: Pool;
  let keyDirectory: string;
  let jwt: JwtService;
  let active: { id: string; token: string };
  let inactive: { id: string; token: string };
  let other: { id: string; token: string };
  const merchantIds: string[] = [];
  const savedEnvironment = { ...process.env };
  const issuer = 'https://coupon-api.test';
  const audience = 'reward-api-test';
  const startsAt = formatThaiDate(new Date(Date.now() + 60_000));
  const expiresAt = formatThaiDate(new Date(Date.now() + 120_000));
  const payload = {
    name: 'E2E Coupon',
    faceValue: '100000000000000000000',
    totalSupply: 500,
    startsAt,
    expiresAt,
  };

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl });
    keyDirectory = await mkdtemp(join(tmpdir(), 'coupon-api-test-'));
    const keys = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    jwt = new JwtService({
      privateKey: keys.privateKey,
      signOptions: { algorithm: 'RS256', issuer, audience, expiresIn: '15m' },
    });
    const publicKeyFile = join(keyDirectory, 'public.pem');
    await writeFile(publicKeyFile, keys.publicKey);
    process.env.DATABASE_URL = databaseUrl;
    process.env.APP_ENV = 'test';
    process.env.AUTH_SIGNING_PRIVATE_KEY_PEM = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    }).privateKey;
    process.env.COUPON_JWT_PUBLIC_KEY_FILE = publicKeyFile;
    process.env.COUPON_JWT_ISSUER = issuer;
    process.env.COUPON_JWT_AUDIENCE = audience;

    [active, inactive, other] = await Promise.all([
      seedMerchant(true),
      seedMerchant(false),
      seedMerchant(true),
    ]);
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = module.createNestApplication({ logger: false });
    await app.init();
  }, 20_000);

  afterAll(async () => {
    process.env = savedEnvironment;
    await app?.close();
    if (pool) {
      await pool.query(
        'DELETE FROM idempotency_key WHERE scope = ANY($1::text[])',
        [merchantIds.map((id) => `merchant:${id}`)],
      );
      await pool.query(
        'DELETE FROM operation WHERE actor_scope = ANY($1::text[])',
        [merchantIds.map((id) => `merchant:${id}`)],
      );
      await pool.query(
        'DELETE FROM coupon_type WHERE merchant_id = ANY($1::text[])',
        [merchantIds],
      );
      await pool.query(
        'DELETE FROM auth_session WHERE merchant_admin_id = ANY($1::text[])',
        [merchantIds.map((id) => `admin-${id}`)],
      );
      await pool.query(
        'DELETE FROM merchant_admin WHERE merchant_id = ANY($1::text[])',
        [merchantIds],
      );
      await pool.query('DELETE FROM merchant WHERE id = ANY($1::text[])', [
        merchantIds,
      ]);
      await pool.end();
    }
    if (keyDirectory) await rm(keyDirectory, { recursive: true, force: true });
  });

  async function seedMerchant(isActive: boolean) {
    const id = `mch_${randomUUID()}`;
    merchantIds.push(id);
    const adminId = `admin-${id}`;
    const sessionId = `session-${id}`;
    const email = `${id}@test.invalid`;
    await pool.query(
      'INSERT INTO merchant (id, name, status, activated_at) VALUES ($1, $2, $3, $4)',
      [id, id, isActive ? 'ACTIVE' : 'PENDING', isActive ? new Date() : null],
    );
    await pool.query(
      `INSERT INTO merchant_admin (id, merchant_id, email, email_normalized, password_hash, display_name)
       VALUES ($1, $2, $3, $3, '$argon2id$fixture', 'Coupon test')`,
      [adminId, id, email],
    );
    await pool.query(
      `INSERT INTO auth_session (id, subject_kind, merchant_admin_id, family_id, refresh_token_hash, expires_at)
       VALUES ($1, 'MERCHANT_ADMIN', $2, $1, $3, now() + interval '1 hour')`,
      [
        sessionId,
        adminId,
        '0x' + createHash('sha256').update(sessionId).digest('hex'),
      ],
    );
    const token = jwt.sign(
      { kind: 'MERCHANT_ADMIN', mid: id, sid: sessionId },
      { subject: adminId, jwtid: randomUUID() },
    );
    return { id, token };
  }

  function post(token: string, key: string, body = payload) {
    return request(app.getHttpServer())
      .post('/v1/coupon-types')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', key)
      .send(body);
  }

  it('returns 202 for concurrent retries and commits one request, operation, event and outbox item', async () => {
    const key = randomUUID();
    const replies = await Promise.all(
      Array.from({ length: 20 }, () => post(active.token, key).expect(202)),
    );
    const body = replies[0].body;
    for (const reply of replies) expect(reply.body).toEqual(body);
    expect(body).toMatchObject({ ...payload, status: 'REQUESTED' });
    const { rows } = await pool.query(
      `SELECT o.status, q.topic, q.sent_at, q.payload, e.actor, e.to_status, s.name
       FROM operation o JOIN outbox q ON q.operation_id = o.id
       JOIN operation_event e ON e.operation_id = o.id
       JOIN operation_step s ON s.operation_id = o.id
       WHERE o.subject_id = $1`,
      [body.couponTypeId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: 'PENDING',
      topic: 'coupon.type.create.v1',
      sent_at: null,
      actor: 'MERCHANT_ADMIN',
      to_status: 'PENDING',
      name: 'createCouponType',
      payload: {
        startDate: String(Date.parse(startsAt) / 1000),
        expireDate: String(Date.parse(expiresAt) / 1000),
      },
    });
    const activeList = await request(app.getHttpServer())
      .get('/v1/coupon-types')
      .set('Authorization', `Bearer ${active.token}`)
      .expect(200);
    expect(activeList.body.couponTypes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          couponTypeId: body.couponTypeId,
          startsAt,
          expiresAt,
        }),
      ]),
    );
    await request(app.getHttpServer())
      .get('/v1/coupon-types')
      .set('Authorization', `Bearer ${other.token}`)
      .expect(200, { couponTypes: [] });
    const conflict = await post(active.token, key, {
      ...payload,
      totalSupply: 501,
    }).expect(409);
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  }, 20_000);

  it('rejects unsigned requests, invalid time zones and inactive merchants', async () => {
    await request(app.getHttpServer())
      .post('/v1/coupon-types')
      .send(payload)
      .expect(401);
    await post('invalid-token', randomUUID()).expect(401);
    const badTime = await post(active.token, randomUUID(), {
      ...payload,
      startsAt: new Date(startsAt).toISOString(),
    }).expect(400);
    expect(badTime.body.error).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { field: 'startsAt' },
    });
    const zeroSupply = await post(active.token, randomUUID(), {
      ...payload,
      totalSupply: 0,
    }).expect(400);
    expect(zeroSupply.body.error.details.field).toBe('totalSupply');
    const rejected = await post(inactive.token, randomUUID()).expect(422);
    expect(rejected.body.error.code).toBe('MERCHANT_WALLET_NOT_READY');
    const result = await pool.query(
      'SELECT id FROM idempotency_key WHERE scope = $1',
      [`merchant:${inactive.id}`],
    );
    expect(result.rows).toEqual([]);
  });

  it('rejects a duplicate name and releases the name after a failed deployment', async () => {
    const draft = { ...payload, name: 'Name Retry Coupon' };
    const first = await post(active.token, randomUUID(), draft).expect(202);
    const duplicate = await post(active.token, randomUUID(), {
      ...draft,
      name: draft.name.toUpperCase(),
    }).expect(409);
    expect(duplicate.body.error.code).toBe('NAME_TAKEN');
    await pool.query("UPDATE coupon_type SET status = 'FAILED' WHERE id = $1", [
      first.body.couponTypeId,
    ]);
    const second = await post(active.token, randomUUID(), draft).expect(202);
    expect(second.body.couponTypeId).not.toBe(first.body.couponTypeId);
  });
});
