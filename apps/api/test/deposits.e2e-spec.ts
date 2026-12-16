import { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { Argon2PasswordHasher } from '../src/auth/infrastructure/hashing/argon2-password-hasher';
import { MockDepositPayments } from '../src/deposits/infrastructure/mock-deposit-payments';

const path = '/v1/deposits';
const alias = '/api/v1/deposits';
const password = 'fixture-only-deposit-password';
const keys = generateKeyPairSync('ec', {
  namedCurve: 'P-256',
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const payload = { amountSatang: '10050' };
const amountBase = '100500000000000000000';
const hash = (value: string) =>
  '0x' + createHash('sha256').update(value).digest('hex');

function merchantFixture() {
  const id = randomUUID();
  return {
    merchantId: `mch_${id}`,
    adminId: `adm_${id}`,
    email: `deposit-${id}@test.invalid`,
  };
}

async function testApp(mock?: true, maxSatang = '5000000', limit = 20) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    APP_ENV: 'test',
    DEPOSIT_MIN_SATANG: '2000',
    DEPOSIT_MAX_SATANG: maxSatang,
    DEPOSIT_CHECKOUT_RATE_LIMIT: String(limit),
    DEPOSIT_CHECKOUT_RATE_WINDOW_SECONDS: '60',
    AUTH_SIGNING_PRIVATE_KEY_PEM: keys.privateKey,
  };
  delete env.MOCK_DEPOSIT_PSP_ENABLED;
  if (mock) env.MOCK_DEPOSIT_PSP_ENABLED = 'true';
  const restore = jest.replaceProperty(process, 'env', env);
  try {
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    const app = module.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    return app;
  } finally {
    restore.restore();
  }
}

describe('THB deposit admission (PostgreSQL e2e)', () => {
  let app: INestApplication;
  let db: DataSource;
  const merchant = merchantFixture();
  const other = merchantFixture();
  const limitedMerchant = merchantFixture();
  const separateMerchant = merchantFixture();
  const fixtureWebhookIds: string[] = [];
  const actors = [merchant, other, limitedMerchant, separateMerchant];
  const scope = (merchantId: string) =>
    `merchant:${merchantId}:POST:/v1/deposits`;

  beforeAll(async () => {
    app = await testApp(true);
    db = app.get(DataSource);
    const passwordHash = await new Argon2PasswordHasher().hash(password);
    for (const actor of actors) {
      await db.query(
        "INSERT INTO merchant (id, name, status, activated_at) VALUES ($1, 'Deposit test', 'ACTIVE', now())",
        [actor.merchantId],
      );
      await db.query(
        `INSERT INTO merchant_admin (id, merchant_id, email, email_normalized, password_hash, display_name)
         VALUES ($1, $2, $3, $3, $4, 'Deposit test')`,
        [actor.adminId, actor.merchantId, actor.email, passwordHash],
      );
    }
  }, 20_000);

  afterAll(async () => {
    try {
      if (!db) return;
      await db.query('DELETE FROM idempotency_key WHERE scope = ANY($1)', [
        actors.map((actor) => scope(actor.merchantId)),
      ]);
      const linkedWebhooks = await db.query<{ webhook_id: string }[]>(
        "SELECT webhook_id FROM thb_deposit WHERE holder_kind = 'MERCHANT' AND holder_id = ANY($1) AND webhook_id IS NOT NULL",
        [actors.map((actor) => actor.merchantId)],
      );
      await db.query(
        "DELETE FROM thb_deposit WHERE holder_kind = 'MERCHANT' AND holder_id = ANY($1)",
        [actors.map((actor) => actor.merchantId)],
      );
      await db.query('DELETE FROM psp_webhook WHERE id = ANY($1)', [
        [
          ...fixtureWebhookIds,
          ...linkedWebhooks.map(({ webhook_id }) => webhook_id),
        ],
      ]);
      await db.query(
        'DELETE FROM login_attempt WHERE identifier_hash = ANY($1)',
        [actors.map((actor) => hash(actor.email))],
      );
      await db.query('DELETE FROM auth_event WHERE subject_id = ANY($1)', [
        actors.map((actor) => actor.adminId),
      ]);
      await db.query(
        'DELETE FROM auth_session WHERE merchant_admin_id = ANY($1)',
        [actors.map((actor) => actor.adminId)],
      );
      await db.query('DELETE FROM merchant_admin WHERE id = ANY($1)', [
        actors.map((actor) => actor.adminId),
      ]);
      await db.query('DELETE FROM merchant WHERE id = ANY($1)', [
        actors.map((actor) => actor.merchantId),
      ]);
    } finally {
      await app?.close();
    }
  });

  async function login(actor = merchant) {
    const response = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: actor.email, password })
      .expect(200);
    return response;
  }

  function submit(
    token: string,
    key = randomUUID(),
    body: object = payload,
    route = path,
    server = app,
  ) {
    return request(server.getHttpServer())
      .post(route)
      .set('Authorization', 'Bearer ' + token)
      .set('Idempotency-Key', key)
      .send(body);
  }

  async function submitPending(token: string) {
    const pending = jest
      .spyOn(MockDepositPayments.prototype, 'prepare')
      .mockImplementationOnce(async (reference) => ({
        status: 'PENDING_PAYMENT',
        reference,
        url: 'https://payments.invalid/deposits/legacy-fixture',
        expiresAt: new Date(Date.now() + 60_000),
      }));
    try {
      return await submit(token).expect(201);
    } finally {
      pending.mockRestore();
    }
  }

  it('documents authenticated create, replay and owner-only status', () => {
    const spec = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().addBearerAuth().build(),
    );
    for (const route of [path, alias]) {
      expect(spec.paths[route].post).toMatchObject({
        security: [{ bearer: [] }],
        parameters: expect.arrayContaining([
          expect.objectContaining({ name: 'Idempotency-Key', required: true }),
        ]),
        requestBody: {
          content: {
            'application/json': {
              schema: {
                additionalProperties: false,
                required: ['amountSatang'],
              },
            },
          },
        },
        responses: {
          '201': {},
          '200': {},
          '429': {
            headers: { 'Retry-After': { schema: { type: 'integer' } } },
          },
        },
      });
      expect(spec.paths[route + '/{depositId}'].get).toMatchObject({
        security: [{ bearer: [] }],
      });
    }
  });

  it('shares a merchant limit across API instances and stops excess requests before calling the PSP', async () => {
    const access = (await login(limitedMerchant)).body.accessToken;
    const separateAccess = (await login(separateMerchant)).body.accessToken;
    const first = await testApp(true, undefined, 2);
    let second: INestApplication | undefined;
    const checkout = jest.spyOn(MockDepositPayments.prototype, 'prepare');
    try {
      second = await testApp(true, undefined, 2);
      const responses = await Promise.all(
        Array.from({ length: 6 }, async (_, index) => {
          const key = randomUUID();
          const response = await submit(
            access,
            key,
            payload,
            index % 2 ? path : alias,
            index % 2 ? first : second,
          );
          return { key, response };
        }),
      );
      const accepted = responses.filter(
        ({ response }) => response.status === 201,
      );
      const limited = responses.filter(
        ({ response }) => response.status === 429,
      );
      expect(accepted).toHaveLength(2);
      expect(limited).toHaveLength(4);
      expect(checkout).toHaveBeenCalledTimes(2);
      for (const { response } of limited) {
        expect(response.body.error.code).toBe('RATE_LIMITED');
        expect(Number(response.headers['retry-after'])).toBeGreaterThanOrEqual(
          1,
        );
        expect(Number(response.headers['retry-after'])).toBeLessThanOrEqual(60);
      }
      const reservations = await db.query(
        'SELECT key FROM idempotency_key WHERE scope = $1 ORDER BY key',
        [scope(limitedMerchant.merchantId)],
      );
      expect(reservations.map(({ key }) => key)).toEqual(
        accepted.map(({ key }) => key).sort(),
      );

      await submit(access, accepted[0].key, payload, alias, second).expect(
        200,
        accepted[0].response.body,
      );
      expect(checkout).toHaveBeenCalledTimes(2);
      await submit(separateAccess, randomUUID(), payload, alias, second).expect(
        201,
      );
      await db.query(
        "UPDATE thb_deposit SET created_at = now() - interval '61 seconds' WHERE holder_id = $1",
        [limitedMerchant.merchantId],
      );
      await submit(access, limited[0].key, payload, path, first).expect(201);
      expect(checkout).toHaveBeenCalledTimes(4);
    } finally {
      checkout.mockRestore();
      await second?.close();
      await first.close();
    }
  }, 20_000);

  it('confirms the exact mock payment once for 20 concurrent requests across both routes', async () => {
    const {
      body: { accessToken },
    } = await login();
    const key = randomUUID();
    const replies = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        submit(accessToken, key, payload, i % 2 ? path : alias),
      ),
    );
    expect(replies.filter((response) => response.status === 201)).toHaveLength(
      1,
    );
    expect(replies.filter((response) => response.status === 200)).toHaveLength(
      19,
    );
    const accepted = replies[0].body;
    expect(accepted).toEqual({
      ...payload,
      amountBase,
      depositId: expect.stringMatching(/^dep_/),
      status: 'CONFIRMED',
      paymentUrl: null,
      expiresAt: expect.any(String),
    });
    for (const response of replies) expect(response.body).toEqual(accepted);
    expect(
      await db.query(
        `SELECT d.id, d.status, d.amount_satang, d.amount_base, d.confirmed_at,
                k.response_status, w.event_type, w.processed_at IS NOT NULL AS processed,
                convert_from(w.raw_body, 'UTF8')::json AS evidence
           FROM thb_deposit d
           JOIN idempotency_key k ON k.deposit_id = d.id
           JOIN psp_webhook w ON w.id = d.webhook_id AND w.provider = 'mock'
          WHERE k.scope = $1 AND k.key = $2`,
        [scope(merchant.merchantId), key],
      ),
    ).toEqual([
      {
        id: accepted.depositId,
        status: 'CONFIRMED',
        amount_satang: '10050',
        amount_base: amountBase,
        confirmed_at: expect.any(Date),
        response_status: 201,
        event_type: 'charge.complete',
        processed: true,
        evidence: {
          depositId: accepted.depositId,
          amountSatang: '10050',
          simulated: true,
        },
      },
    ]);
    expect(
      await db.query('SELECT id FROM operation WHERE subject_id = $1', [
        accepted.depositId,
      ]),
    ).toEqual([]);
    await submit(accessToken, key, { amountSatang: '10051' })
      .expect(409)
      .expect(({ body }) =>
        expect(body.error.code).toBe('IDEMPOTENCY_KEY_REUSED'),
      );
  });

  it('validates canonical satang, configurable inclusive limits, authentication and request fields', async () => {
    await request(app.getHttpServer()).post(path).send(payload).expect(401);
    await request(app.getHttpServer())
      .get(path + '/dep_unknown')
      .expect(401);
    const {
      body: { accessToken },
    } = await login();
    await request(app.getHttpServer())
      .post(path)
      .set('Authorization', 'Bearer ' + accessToken)
      .send(payload)
      .expect(400)
      .expect(({ body }) =>
        expect(body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED'),
      );
    for (const body of [
      { amountSatang: '1999' },
      { amountSatang: '5000001' },
      { amountSatang: 2000 },
      { amountSatang: '02000' },
      { amountSatang: '20.00' },
      { amountSatang: '-2000' },
      { amountSatang: '2000', holderId: other.merchantId },
      {},
    ]) {
      const key = randomUUID();
      await submit(accessToken, key, body)
        .expect(400)
        .expect(({ body }) =>
          expect(body.error.code).toBe('VALIDATION_FAILED'),
        );
      expect(
        await db.query('SELECT id FROM idempotency_key WHERE key = $1', [key]),
      ).toEqual([]);
    }
    await submit(accessToken, randomUUID(), { amountSatang: '2000' }).expect(
      201,
    );
    const maximum = await submit(accessToken, randomUUID(), {
      amountSatang: '5000000',
    }).expect(201);
    expect(maximum.body).toMatchObject({
      amountSatang: '5000000',
      amountBase: '50000000000000000000000',
      status: 'CONFIRMED',
    });
    const lowerCap = await testApp(true, '10049');
    try {
      await submit(accessToken, randomUUID(), payload, path, lowerCap).expect(
        400,
      );
      await submit(
        accessToken,
        randomUUID(),
        { amountSatang: '10049' },
        path,
        lowerCap,
      ).expect(201);
    } finally {
      await lowerCap.close();
    }
  });

  it('reads real owner-scoped status for refreshed tokens and derives expiry without writing', async () => {
    const owner = await login();
    const foreign = await login(other);
    const accepted = await submitPending(owner.body.accessToken);
    const url = path + '/' + accepted.body.depositId;
    const before = await request(app.getHttpServer())
      .get(url)
      .set('Authorization', 'Bearer ' + owner.body.accessToken)
      .expect(200);
    expect(before.body).toMatchObject({
      status: 'PENDING_PAYMENT',
      confirmedAt: null,
      mintedAt: null,
      mint: null,
      reversal: null,
    });
    await request(app.getHttpServer())
      .get(url)
      .set('Authorization', 'Bearer ' + foreign.body.accessToken)
      .expect(404)
      .expect(({ body }) => expect(body.error.code).toBe('DEPOSIT_NOT_FOUND'));
    await db.query(
      "UPDATE thb_deposit SET expires_at = now() - interval '1 second' WHERE id = $1",
      [accepted.body.depositId],
    );
    const cookies = owner.headers['set-cookie'] as unknown as string[];
    const cookie = cookies
      .find((entry) => entry.startsWith('refresh_token='))
      ?.split(';')[0];
    if (!cookie) throw new Error('Login did not return a refresh cookie');
    const refresh = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Cookie', cookie)
      .expect(201);
    const expired = await request(app.getHttpServer())
      .get(url)
      .set('Authorization', 'Bearer ' + refresh.body.accessToken)
      .expect(200);
    expect(expired.body.status).toBe('EXPIRED');
    expect(
      await db.query('SELECT status FROM thb_deposit WHERE id = $1', [
        accepted.body.depositId,
      ]),
    ).toEqual([{ status: 'PENDING_PAYMENT' }]);
    await request(app.getHttpServer())
      .get(url)
      .set('Authorization', 'Bearer ' + owner.body.accessToken)
      .expect(401);
  });

  it('reads a confirmed deposit only after the database records accepted payment evidence', async () => {
    const {
      body: { accessToken },
    } = await login();
    const accepted = await submitPending(accessToken);
    const depositId = accepted.body.depositId;
    await expect(
      db.query("UPDATE thb_deposit SET status = 'CONFIRMED' WHERE id = $1", [
        depositId,
      ]),
    ).rejects.toMatchObject({
      driverError: { code: '23514', constraint: 'ck_dep_needs_webhook' },
    });
    const webhookId = 'wh_' + randomUUID();
    fixtureWebhookIds.push(webhookId);
    await db.query(
      `INSERT INTO psp_webhook (id, provider, provider_event_id, event_type, raw_body, signature, signature_ok)
       VALUES ($1, 'mock', $1, 'charge.complete', '{}', 'fixture-signature', true)`,
      [webhookId],
    );
    await db.query(
      "UPDATE thb_deposit SET status = 'CONFIRMED', webhook_id = $2 WHERE id = $1",
      [depositId, webhookId],
    );
    const confirmed = await request(app.getHttpServer())
      .get(path + '/' + depositId)
      .set('Authorization', 'Bearer ' + accessToken)
      .expect(200);
    expect(confirmed.body).toMatchObject({
      status: 'CONFIRMED',
      confirmedAt: expect.any(String),
      mintedAt: null,
      mint: null,
    });
  });

  it('rolls back the deposit and key if saving the acknowledgement fails, then retries', async () => {
    const {
      body: { accessToken },
    } = await login();
    const key = randomUUID();
    const reference = hash(
      JSON.stringify([scope(merchant.merchantId), key]),
    ).slice(2);
    await db.query(`
      CREATE FUNCTION fail_deposit_test_ack() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'test-only failure';
      END $$;
      CREATE TRIGGER fail_deposit_test_ack BEFORE UPDATE ON idempotency_key
      FOR EACH ROW WHEN (NEW.key = '${key}' AND NEW.deposit_id IS NOT NULL)
      EXECUTE FUNCTION fail_deposit_test_ack();
    `);
    try {
      await submit(accessToken, key)
        .expect(503)
        .expect(({ body }) =>
          expect(body.error.code).toBe('DEPOSIT_UNAVAILABLE'),
        );
      expect(
        await db.query('SELECT id FROM idempotency_key WHERE key = $1', [key]),
      ).toEqual([]);
      expect(
        await db.query('SELECT id FROM thb_deposit WHERE provider_ref = $1', [
          reference,
        ]),
      ).toEqual([]);
      expect(
        await db.query(
          "SELECT id FROM psp_webhook WHERE provider = 'mock' AND provider_event_id = $1",
          [reference],
        ),
      ).toEqual([]);
    } finally {
      await db.query(
        'DROP TRIGGER fail_deposit_test_ack ON idempotency_key; DROP FUNCTION fail_deposit_test_ack();',
      );
    }
    await submit(accessToken, key).expect(201);
  });

  it('disables new checkout by default and keeps replay and status available', async () => {
    const {
      body: { accessToken },
    } = await login();
    const key = randomUUID();
    const accepted = await submit(accessToken, key).expect(201);
    const disabled = await testApp();
    try {
      const newKey = randomUUID();
      await submit(accessToken, newKey, payload, path, disabled)
        .expect(503)
        .expect(({ body }) =>
          expect(body.error.code).toBe('PAYMENT_UNAVAILABLE'),
        );
      expect(
        await db.query('SELECT id FROM idempotency_key WHERE key = $1', [
          newKey,
        ]),
      ).toEqual([]);
      await submit(accessToken, key, payload, alias, disabled).expect(
        200,
        accepted.body,
      );
      await request(disabled.getHttpServer())
        .get(path + '/' + accepted.body.depositId)
        .set('Authorization', 'Bearer ' + accessToken)
        .expect(200);
    } finally {
      await disabled.close();
    }
  });
});
