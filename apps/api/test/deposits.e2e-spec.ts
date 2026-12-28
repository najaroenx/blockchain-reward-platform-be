import { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import {
  TOKEN_SIGNER,
  TokenSignerPort,
} from '../src/auth/application/ports/token-signer.port';
import { Argon2PasswordHasher } from '../src/auth/infrastructure/hashing/argon2-password-hasher';

const path = '/v1/deposits';
const alias = '/api/v1/deposits';
const password = 'fixture-only-deposit-password';
const keys = generateKeyPairSync('ec', {
  namedCurve: 'P-256',
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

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

async function testApp(limit = 20) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    APP_ENV: 'test',
    DEPOSIT_MIN_SATANG: '2000',
    DEPOSIT_MAX_SATANG: '5000000',
    DEPOSIT_CHECKOUT_RATE_LIMIT: String(limit),
    DEPOSIT_CHECKOUT_RATE_WINDOW_SECONDS: '60',
    AUTH_SIGNING_PRIVATE_KEY_PEM: keys.privateKey,
  };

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
  const actors = [merchant, other, limitedMerchant, separateMerchant];
  const platformId = 'plat_' + randomUUID();
  const username = 'test-' + randomUUID();
  const payload = { merchantId: merchant.merchantId, amount: '100.50' };
  let accessToken: string;
  function platformLogin(pass = password) {
    return request(app.getHttpServer())
      .post('/api/v1/auth/platform/login')
      .send({ username, password: pass });
  }
  beforeAll(async () => {
    app = await testApp();
    db = app.get(DataSource);
    const passwordHash = await new Argon2PasswordHasher().hash(password);
    await db.query(
      'INSERT INTO platform_admin (id,username,password_hash) VALUES ($1,$2,$3)',
      [platformId, username, passwordHash],
    );
    accessToken = (await platformLogin().expect(200)).body.accessToken;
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
      await db.query('DELETE FROM idempotency_key WHERE scope=$1', [
        `platform:${platformId}:POST:/v1/deposits`,
      ]);
      await db.query(
        "DELETE FROM thb_deposit WHERE holder_kind='MERCHANT' AND holder_id=ANY($1)",
        [actors.map((a) => a.merchantId)],
      );
      await db.query('DELETE FROM auth_event WHERE subject_id=$1', [
        platformId,
      ]);
      await db.query('DELETE FROM auth_session WHERE platform_admin_id=$1', [
        platformId,
      ]);
      await db.query('DELETE FROM platform_admin WHERE id=$1', [platformId]);
      await db.query('DELETE FROM login_attempt WHERE identifier_hash=$1', [
        hash('platform:' + username),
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
    key: string = randomUUID(),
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

  it('issues a platform token without a merchant refresh cookie and rejects wrong credentials', async () => {
    await platformLogin('wrong').expect(401);
    const response = await platformLogin().expect(200);
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(response.body.subject).toMatchObject({
      id: platformId,
      kind: 'PLATFORM_ADMIN',
      merchantId: null,
    });
    expect(response.body.refreshToken).toBeUndefined();
  });
  it('replays a deposit saved under the pre-refactor scope through either route', async () => {
    const key = randomUUID();
    const depositId = 'dep_' + randomUUID();
    const confirmedAt = new Date().toISOString();
    const receipt = {
      depositId,
      merchantId: payload.merchantId,
      amountSatang: '10050',
      amountBase,
      status: 'CONFIRMED',
      confirmedAt,
    };
    const fingerprint = hash(
      JSON.stringify({
        amountSatang: '10050',
        merchantId: payload.merchantId,
      }),
    );
    await db.query(
      `INSERT INTO thb_deposit (id,holder_kind,holder_id,provider,provider_ref,amount_satang,amount_base,status,confirmed_by,confirmed_at)
       VALUES ($1,'MERCHANT',$2,'manual',$1,10050,$3,'CONFIRMED',$4,$5)`,
      [depositId, merchant.merchantId, amountBase, platformId, confirmedAt],
    );
    await db.query(
      `INSERT INTO idempotency_key (id,scope,key,fingerprint,expires_at,deposit_id,response_status,response_body)
       VALUES ($1,$2,$3,$4,now()+interval '1 hour',$5,201,$6)`,
      [
        randomUUID(),
        `platform:${platformId}:POST:/v1/deposits`,
        key,
        fingerprint,
        depositId,
        receipt,
      ],
    );
    const count = async () =>
      db.query('SELECT count(*) FROM thb_deposit WHERE confirmed_by=$1', [
        platformId,
      ]);
    const before = await count();
    for (const route of [path, alias]) {
      await submit(accessToken, key, payload, route).expect(200, {
        ...payload,
        depositId,
        amountBase,
        status: receipt.status,
        confirmedAt,
      });
    }
    await submit(accessToken, key, {
      ...payload,
      amount: '100.51',
    }).expect(409);
    expect(await count()).toEqual(before);
  });

  it('confirms once across both aliases and persists the operator without a PSP or credit', async () => {
    const key = randomUUID();
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        submit(accessToken, key, payload, i % 2 ? alias : path),
      ),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 200)).toHaveLength(19);
    const body = results[0].body;
    expect(body).toEqual({
      ...payload,
      depositId: expect.any(String),
      amountBase,
      confirmedAt: expect.any(String),
      status: 'CONFIRMED',
    });
    await submit(accessToken, key, { ...payload, amount: '100.5' }).expect(
      200,
      body,
    );
    for (const result of results) expect(result.body).toEqual(body);
    expect(
      await db.query(
        `SELECT d.confirmed_by,d.webhook_id,d.provider,d.expires_at,m.deposit_id AS minted
      FROM thb_deposit d JOIN idempotency_key k ON d.id=k.deposit_id LEFT JOIN thb_mint m ON m.deposit_id=d.id WHERE k.key=$1`,
        [key],
      ),
    ).toEqual([
      {
        confirmed_by: platformId,
        webhook_id: null,
        provider: 'manual',
        expires_at: null,
        minted: null,
      },
    ]);
    await submit(accessToken, key, {
      ...payload,
      amount: '100.51',
    }).expect(409);
    await submit(accessToken, key, {
      ...payload,
      merchantId: other.merchantId,
    }).expect(409);
    await expect(
      db.query('UPDATE thb_deposit SET confirmed_at=now() WHERE id=$1', [
        body.depositId,
      ]),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      db.query('UPDATE thb_deposit SET confirmed_by=NULL WHERE id=$1', [
        body.depositId,
      ]),
    ).rejects.toMatchObject({ code: '23514' });
  });
  it('rejects a customer before validating a deposit or looking up its owner', async () => {
    const signer = app.get<TokenSignerPort>(TOKEN_SIGNER);
    const token = await signer.sign(
      { kind: 'CUSTOMER', id: 'customer_test' },
      'session_test',
      60,
    );
    for (const route of [path, alias]) {
      await submit(token, randomUUID(), {}, route)
        .expect(403)
        .expect(({ body }) => expect(body.error.code).toBe('FORBIDDEN'));
      await request(app.getHttpServer())
        .get(route + '/dep_unknown')
        .set('Authorization', 'Bearer ' + token)
        .expect(403);
    }
  });

  it('keeps read access scoped to the merchant and blocks self-credit', async () => {
    const { body } = await submit(accessToken).expect(201);
    const own = (await login()).body.accessToken;
    const foreign = (await login(other)).body.accessToken;
    for (const route of [path, alias])
      await submit(own, randomUUID(), payload, route).expect(403);
    const get = (token: string) =>
      request(app.getHttpServer())
        .get(path + '/' + body.depositId)
        .set('Authorization', 'Bearer ' + token);
    await get(own)
      .expect(200)
      .expect(({ body }) =>
        expect(body).toMatchObject({ mint: null, status: 'CONFIRMED' }),
      );
    await get(foreign).expect(404);
    await get(own).expect(({ body }) =>
      expect(body.verification).toBeUndefined(),
    );
    await get(accessToken)
      .expect(200)
      .expect(({ body: view }) =>
        expect(view).toMatchObject({
          confirmedAt: body.confirmedAt,
          amount: payload.amount,
          verification: {
            operatorId: platformId,
            merchantId: merchant.merchantId,
            reference: body.depositId,
            rejection: null,
            checkedAt: expect.any(String),
          },
        }),
      );
    await expect(
      db.query(
        "UPDATE deposit_verification SET rejection='oops' WHERE deposit_id=$1",
        [body.depositId],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Authorization', 'Bearer ' + own)
      .expect(204);
    await get(own)
      .expect(401)
      .expect(({ body }) => expect(body.error.code).toBe('UNAUTHENTICATED'));
  });
  it('reads expired historical checkouts without converting them to manual deposits', async () => {
    const id = 'dep_' + randomUUID();
    await db.query(
      `INSERT INTO thb_deposit(id,holder_kind,holder_id,provider,provider_ref,amount_satang,amount_base,expires_at)
      VALUES ($1,'MERCHANT',$2,'legacy',$1,10050,$3,now()-interval '1 hour')`,
      [id, merchant.merchantId, amountBase],
    );
    const token = (await login()).body.accessToken;
    await request(app.getHttpServer())
      .get(path + '/' + id)
      .set('Authorization', 'Bearer ' + token)
      .expect(200)
      .expect(({ body }) =>
        expect(body).toMatchObject({
          status: 'EXPIRED',
          mint: null,
          confirmedAt: null,
        }),
      );
    await expect(
      db.query(
        `UPDATE thb_deposit SET provider='manual',confirmed_by=$1,status='CONFIRMED',expires_at=NULL WHERE id=$2`,
        [platformId, id],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    expect(
      await db.query(
        'SELECT status,confirmed_by FROM thb_deposit WHERE id=$1',
        [id],
      ),
    ).toEqual([{ status: 'PENDING_PAYMENT', confirmed_by: null }]);
  });

  it('requires a platform operator for direct manual inserts', async () => {
    await expect(
      db.query(
        `INSERT INTO thb_deposit(id,holder_kind,holder_id,provider,provider_ref,amount_satang,amount_base,status,confirmed_at)
        VALUES ($1,'MERCHANT',$2,'manual',$1,10050,$3,'CONFIRMED',now())`,
        ['dep_' + randomUUID(), merchant.merchantId, amountBase],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('checks live platform access before a replay', async () => {
    const token = (await platformLogin()).body.accessToken;
    const key = randomUUID();
    await submit(token, key).expect(201);
    await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Authorization', 'Bearer ' + token)
      .expect(204);
    await submit(token, key).expect(401);
    await db.query('UPDATE platform_admin SET disabled_at=now() WHERE id=$1', [
      platformId,
    ]);
    try {
      await submit(accessToken, key).expect(401);
      await platformLogin().expect(401);
    } finally {
      await db.query('UPDATE platform_admin SET disabled_at=NULL WHERE id=$1', [
        platformId,
      ]);
      await submit(accessToken, key).expect(401);
      accessToken = (await platformLogin().expect(200)).body.accessToken;
    }
  });
  it('rejects invalid amounts, untrusted fields and unavailable merchants', async () => {
    await request(app.getHttpServer()).post(path).send(payload).expect(401);
    await submit(accessToken, 'bad').expect(400);
    await submit(accessToken, randomUUID(), {
      merchantId: payload.merchantId,
      amountSatang: '10050',
    }).expect(400);
    for (const amount of [
      '19.99',
      '50000.01',
      '03000',
      100.5,
      '20.009',
      '2e2',
      '0',
      '-20',
    ])
      await submit(accessToken, randomUUID(), {
        ...payload,
        amount,
      }).expect(400);
    await submit(accessToken, randomUUID(), {
      ...payload,
      confirmedBy: platformId,
    }).expect(400);
    await submit(accessToken, randomUUID(), {
      ...payload,
      merchantId: 'missing',
    }).expect(404);
    await db.query(
      "UPDATE merchant SET status='SUSPENDED', activated_at=NULL WHERE id=$1",
      [separateMerchant.merchantId],
    );
    await submit(accessToken, randomUUID(), {
      ...payload,
      merchantId: separateMerchant.merchantId,
    }).expect(403);
    for (const amount of ['20', '50000.00'])
      await submit(accessToken, randomUUID(), {
        ...payload,
        amount,
      }).expect(201);
  });
  it('shares limits across routes but allows replay', async () => {
    const server = await testApp(1);
    const input = { ...payload, merchantId: limitedMerchant.merchantId };
    const key = randomUUID();
    try {
      await submit(accessToken, key, input, path, server).expect(201);
      await submit(accessToken, randomUUID(), input, alias, server)
        .expect(429)
        .expect('Retry-After', /^[1-9]/);
      await submit(accessToken, key, input, alias, server).expect(200);
    } finally {
      await server.close();
    }
  });
  it('documents the manual flow without PSP', () => {
    const spec = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().build(),
    );
    expect(spec.paths[path].post?.requestBody).toMatchObject({
      content: {
        'application/json': {
          schema: {
            required: ['merchantId', 'amount'],
            properties: { amount: { type: 'string', example: '100.50' } },
          },
        },
      },
    });
    expect(spec.paths[path].post?.responses).toMatchObject({
      '200': {},
      '201': {},
      '403': {},
      '409': {},
    });
    expect(spec.paths['/api/v1/webhooks/psp/{provider}']).toBeUndefined();
    expect(spec.paths['/api/v1/auth/platform/login'].post).toBeDefined();
  });
  it('rolls back the deposit and key if saving the acknowledgement fails, then retries', async () => {
    const key = randomUUID();
    const count = async () =>
      db.query('SELECT id FROM thb_deposit WHERE confirmed_by=$1 ORDER BY id', [
        platformId,
      ]);
    const before = await count();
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
      expect(await count()).toEqual(before);
    } finally {
      await db.query(
        'DROP TRIGGER fail_deposit_test_ack ON idempotency_key; DROP FUNCTION fail_deposit_test_ack();',
      );
    }
    await submit(accessToken, key).expect(201);
  });
});
