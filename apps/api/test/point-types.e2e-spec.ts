import { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { Argon2PasswordHasher } from '../src/auth/infrastructure/hashing/argon2-password-hasher';
import { acceptedPointTypeSchema } from '../src/point-type/point-type.dto';

interface MerchantFixture {
  merchantId: string;
  adminId: string;
  email: string;
}

const password = 'correct-horse-battery-staple';
const path = '/api/v1/point-types';
const identity = { name: 'Test Points', symbol: 'TP', decimals: 18 };
const payload = { ...identity, business: { model: 2, lotPolicy: 'FEFO_ONLY' } };

function fixture(): MerchantFixture {
  const id = randomUUID();
  return {
    merchantId: `mch_${id}`,
    adminId: `adm_${id}`,
    email: `point-${id}@shop.co.th`,
  };
}

async function buildApp(flag?: 'true') {
  const env = { ...process.env };
  delete env.POINT_TYPE_ADMISSION_ENABLED;
  if (flag) env.POINT_TYPE_ADMISSION_ENABLED = flag;
  const override = jest.replaceProperty(process, 'env', env);
  try {
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    const app = module.createNestApplication();
    await app.init();
    return app;
  } finally {
    override.restore();
  }
}

describe('Point types (e2e)', () => {
  let app: INestApplication;
  let db: DataSource;
  const active = fixture();
  const pending = fixture();
  const unprovisioned = fixture();

  beforeAll(async () => {
    app = await buildApp('true');
    db = app.get(DataSource);
    const passwordHash = await new Argon2PasswordHasher().hash(password);
    for (const account of [active, pending, unprovisioned]) {
      await db.query(
        'INSERT INTO merchant (id, name, status, activated_at) VALUES ($1, $2, $3, $4)',
        [
          account.merchantId,
          'Point Type Test Merchant',
          account === pending ? 'PENDING' : 'ACTIVE',
          account === pending ? null : new Date(),
        ],
      );
      await db.query(
        `INSERT INTO merchant_admin (id, merchant_id, email, email_normalized, password_hash, display_name)
         VALUES ($1, $2, $3, $3, $4, 'Owner')`,
        [account.adminId, account.merchantId, account.email, passwordHash],
      );
    }
    await db.query(
      `INSERT INTO wallet (id, address, key_ref, owner_kind, owner_id, status, live_at)
       VALUES ($1, $2, 'test-fixture', 'MERCHANT', $3, 'LIVE', now())`,
      [
        `wallet_${randomUUID()}`,
        `0x${randomBytes(20).toString('hex')}`,
        active.merchantId,
      ],
    );
  });

  afterAll(async () => {
    const fixtures = [active, pending, unprovisioned];
    const merchantIds = fixtures.map((account) => account.merchantId);
    const adminIds = fixtures.map((account) => account.adminId);
    const scopes = merchantIds.map((merchantId) => `merchant:${merchantId}`);
    const identifiers = fixtures.map(
      ({ email }) => `0x${createHash('sha256').update(email).digest('hex')}`,
    );

    try {
      if (db) {
        await db.query('DELETE FROM idempotency_key WHERE scope = ANY($1)', [
          adminIds.map((adminId) => `point-type:create:${adminId}`),
        ]);
        await db.query('DELETE FROM operation WHERE actor_scope = ANY($1)', [
          scopes,
        ]);
        await db.query('DELETE FROM point_type WHERE merchant_id = ANY($1)', [
          merchantIds,
        ]);
        await db.query(
          "DELETE FROM wallet WHERE owner_kind = 'MERCHANT' AND owner_id = ANY($1)",
          [merchantIds],
        );
        await db.query(
          'DELETE FROM login_attempt WHERE identifier_hash = ANY($1)',
          [identifiers],
        );
        await db.query('DELETE FROM auth_event WHERE subject_id = ANY($1)', [
          adminIds,
        ]);
        await db.query(
          'DELETE FROM auth_session WHERE merchant_admin_id = ANY($1)',
          [adminIds],
        );
        await db.query('DELETE FROM merchant_admin WHERE id = ANY($1)', [
          adminIds,
        ]);
        await db.query('DELETE FROM merchant WHERE id = ANY($1)', [
          merchantIds,
        ]);
      }
    } finally {
      await app?.close();
    }
  });

  async function bearer(account: MerchantFixture, server = app) {
    const login = await request(server.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: account.email, password })
      .expect(200);
    const token: unknown = login.body.accessToken;
    expect(typeof token).toBe('string');
    return `Bearer ${String(token)}`;
  }

  function submit(
    authorization: string,
    key: string = randomUUID(),
    body: object = payload,
  ) {
    return request(app.getHttpServer())
      .post(path)
      .set('Authorization', authorization)
      .set('Idempotency-Key', key)
      .send(body);
  }

  it('documents bearer authentication, Idempotency-Key and the accepted response', () => {
    const document = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().addBearerAuth().build(),
    );
    const post = document.paths[path]?.post;
    expect(post?.security).toEqual([{ bearer: [] }]);
    expect(post?.parameters).toContainEqual(
      expect.objectContaining({ name: 'Idempotency-Key', required: true }),
    );
    expect(post?.responses['202']).toHaveProperty('headers.Location');
  });

  it('leaves admission disabled by default', async () => {
    const disabled = await buildApp();
    try {
      const authorization = await bearer(active, disabled);
      await request(disabled.getHttpServer())
        .post(path)
        .set('Authorization', authorization)
        .set('Idempotency-Key', randomUUID())
        .send(payload)
        .expect(404);
    } finally {
      await disabled.close();
    }
  });

  it('queues one point type for 20 concurrent requests and replays the same result', async () => {
    const authorization = await bearer(active);
    const key = randomUUID();
    const replies = await Promise.all(
      Array.from({ length: 20 }, () => submit(authorization, key).expect(202)),
    );
    const accepted = acceptedPointTypeSchema.parse(replies[0].body);
    expect(accepted).toMatchObject({ ...payload, status: 'REQUESTED' });
    for (const reply of replies) {
      expect(reply.body).toEqual(accepted);
      expect(reply.headers.location).toBe(
        `/v1/operations/${accepted.operationId}`,
      );
    }
    const rows: unknown = await db.query(
      `SELECT p.name, p.symbol, p.decimals, p.status, p.business_model,
              p.program_start_at, p.program_expire_at, p.lot_policy,
              o.id AS operation_id, o.kind, o.status AS operation_status,
              s.name AS step, s.status AS step_status, e.actor, b.topic,
              b.payload, k.response_status, k.response_body
         FROM point_type p
         JOIN operation o ON o.subject_id = p.id
         JOIN operation_step s ON s.operation_id = o.id
         JOIN operation_event e ON e.operation_id = o.id
         JOIN outbox b ON b.operation_id = o.id
         JOIN idempotency_key k ON k.operation_id = o.id
        WHERE p.merchant_id = $1 ORDER BY s.step_index`,
      [active.merchantId],
    );
    expect(rows).toEqual(
      ['deployPointToken', 'configureBusiness'].map((step) => ({
        ...identity,
        status: 'REQUESTED',
        business_model: 2,
        program_start_at: null,
        program_expire_at: null,
        lot_policy: 'FEFO_ONLY',
        operation_id: accepted.operationId,
        kind: 'POINT_TYPE_CREATE',
        operation_status: 'PENDING',
        step,
        step_status: 'PENDING',
        actor: 'MERCHANT_ADMIN',
        topic: 'point-type.create.v1',
        payload: {
          pointTypeId: accepted.pointTypeId,
          merchantId: active.merchantId,
          name: payload.name,
          symbol: payload.symbol,
          business: payload.business,
        },
        response_status: 202,
        response_body: accepted,
      })),
    );

    const reuse = await submit(authorization, key, {
      ...payload,
      name: 'Different Points',
    }).expect(409);
    expect(reuse.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('binds the requested business to the draft and the idempotency key', async () => {
    const auth = await bearer(active);
    const key = randomUUID();
    const draft = {
      ...payload,
      name: 'Configured',
      symbol: 'CFG',
      business: { model: 2, lotPolicy: 'FEFO_ONLY' },
    };
    const changed = {
      ...draft,
      business: { model: 3, lotPolicy: 'USER_SELECT' },
    };
    await submit(auth, key, {
      ...draft,
      business: { model: 2, lotPolicy: 'USER_SELECT' },
    }).expect(400);
    const accepted = await submit(auth, key, draft).expect(202);
    expect(accepted.body.business).toEqual(draft.business);
    expect((await submit(auth, key, draft).expect(202)).body).toEqual(
      accepted.body,
    );
    await submit(auth, key, changed).expect(409);
    expect(
      await db.query(
        'SELECT business_model, lot_policy FROM point_type WHERE id = $1',
        [accepted.body.pointTypeId],
      ),
    ).toEqual([{ business_model: 2, lot_policy: 'FEFO_ONLY' }]);
  });

  it('validates inputs and maps the database uniqueness constraints', async () => {
    const authorization = await bearer(active);
    const testPayload = { ...payload, name: 'Validation Points', symbol: 'VP' };

    const missingKey = await request(app.getHttpServer())
      .post(path)
      .set('Authorization', authorization)
      .send(testPayload)
      .expect(400);
    expect(missingKey.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    const invalidKey = await submit(authorization, 'short', testPayload).expect(
      400,
    );
    expect(invalidKey.body.error.code).toBe('IDEMPOTENCY_KEY_INVALID');
    for (const invalid of [
      identity,
      {
        ...testPayload,
        business: {
          model: 1,
          programStartAt: '2020-01-01T00:00:00Z',
          programExpireAt: '2021-01-01T00:00:00Z',
        },
      },
      { ...testPayload, name: '   ' },
      { ...testPayload, symbol: 'vP' },
      { ...testPayload, decimals: 6 },
    ]) {
      const rejected = await submit(
        authorization,
        randomUUID(),
        invalid,
      ).expect(400);
      expect(rejected.body.error.code).toBe('VALIDATION_FAILED');
    }

    await submit(authorization, randomUUID(), testPayload).expect(202);
    const symbolConflict = await submit(authorization, randomUUID(), {
      ...testPayload,
      name: 'Other Name',
    }).expect(409);
    expect(symbolConflict.body.error.code).toBe('SYMBOL_TAKEN');

    const nameConflict = await submit(authorization, randomUUID(), {
      ...testPayload,
      name: '  validation points  ',
      symbol: 'OTHER',
    }).expect(409);
    expect(nameConflict.body.error.code).toBe('NAME_TAKEN');
  });

  it('requires a current merchant session and a ready merchant wallet', async () => {
    await request(app.getHttpServer()).post(path).send(payload).expect(401);

    const pendingReply = await submit(await bearer(pending)).expect(403);
    expect(pendingReply.body.error.code).toBe('MERCHANT_NOT_ACTIVE');
    const walletReply = await submit(await bearer(unprovisioned)).expect(422);
    expect(walletReply.body.error.code).toBe('MERCHANT_WALLET_NOT_READY');
    const rejectedWrites: unknown = await db.query(
      `SELECT id FROM point_type WHERE merchant_id = ANY($1)`,
      [[pending.merchantId, unprovisioned.merchantId]],
    );
    expect(rejectedWrites).toEqual([]);

    const authorization = await bearer(active);
    await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Authorization', authorization)
      .expect(204);
    const revoked = await submit(authorization).expect(403);
    expect(revoked.body.error.code).toBe('FORBIDDEN');
  });
});
