import { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { Subject } from '../src/auth/domain/subject';
import { Argon2PasswordHasher } from '../src/auth/infrastructure/hashing/argon2-password-hasher';
import { LocalPemTokenSigner } from '../src/auth/infrastructure/signing/local-pem-token-signer';

const path = '/v1/coupons/redeem';
const alias = '/api/v1/coupons/redeem';
const password = 'fixture-only-redeem-password';
const binding = { issuer: 'redeem.test', audience: 'reward-api.test' };
const chainId = '31337';
const tokenTtlSeconds = 900;
const maxTypeId = ((1n << 256n) - 1n).toString();
const address = () => '0x' + randomBytes(20).toString('hex');
const couponContractAddress = address();
const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const signer = new LocalPemTokenSigner(keys.privateKey, binding);

interface WalletFixture {
  subject: Subject;
  ownerId: string;
  walletAddress: string;
  sessionId: string;
}

async function testApp(enabled: boolean, rateLimit = 20) {
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    COUPON_REDEEM_ENABLED: String(enabled),
    COUPON_REDEEM_CHAIN_ID: chainId,
    COUPON_REDEEM_CONTRACT_ADDRESS: couponContractAddress,
    COUPON_REDEEM_RATE_LIMIT: String(rateLimit),
    COUPON_REDEEM_RATE_WINDOW_SECONDS: '60',
    AUTH_JWT_ISSUER: binding.issuer,
    AUTH_JWT_AUDIENCE: binding.audience,
    AUTH_SIGNING_PRIVATE_KEY_PEM: keys.privateKey
      .export({ type: 'pkcs8', format: 'pem' })
      .toString(),
  });
  try {
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    const app = module.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    return app;
  } finally {
    env.restore();
  }
}

describe('Redeem admission (PostgreSQL e2e)', () => {
  let app: INestApplication;
  let db: DataSource;
  let merchant: WalletFixture;
  let customer: WalletFixture;
  let noWallet: WalletFixture;
  const fixtures: WalletFixture[] = [];
  const couponTypeIds: string[] = [];
  const email = `redeem-${randomUUID()}@test.invalid`;
  const hash = (value: string) =>
    '0x' + createHash('sha256').update(value).digest('hex');

  async function seedWallet(kind: 'MERCHANT_ADMIN' | 'CUSTOMER', ready = true) {
    const suffix = randomUUID();
    const ownerId = `${kind === 'CUSTOMER' ? 'cust' : 'mch'}_${suffix}`;
    const subject: Subject =
      kind === 'CUSTOMER'
        ? { kind, id: ownerId }
        : { kind, id: `adm_${suffix}`, merchantId: ownerId };
    const sessionId = `ses_${suffix}`;
    const walletAddress = address();
    fixtures.push({ subject, ownerId, walletAddress, sessionId });
    if (kind === 'CUSTOMER') {
      const challengeId = `ch_${ownerId}`;
      const phone =
        '+' + randomBytes(6).readUIntBE(0, 6).toString().padStart(15, '1');
      await db.query(
        `INSERT INTO otp_challenge (id, phone_e164, code_hash, pepper_ref, status, expires_at, verified_at)
         VALUES ($1, $2, $3, 'kms://test-pepper', 'VERIFIED', now() + interval '1 hour', now())`,
        [challengeId, phone, hash(challengeId)],
      );
      await db.query(
        `INSERT INTO customer (id, phone_e164, status, phone_verified_at, verified_challenge_id)
         VALUES ($1, $2, 'ACTIVE', now(), $3)`,
        [ownerId, phone, challengeId],
      );
    } else {
      await db.query(
        "INSERT INTO merchant (id, name, status, activated_at) VALUES ($1, 'Redeem test', 'ACTIVE', now())",
        [ownerId],
      );
      await db.query(
        `INSERT INTO merchant_admin (id, merchant_id, email, email_normalized, password_hash, display_name)
         VALUES ($1, $2, $3, $3, $4, 'Redeem test')`,
        [
          subject.id,
          ownerId,
          ready ? email : `${subject.id}@test.invalid`,
          await new Argon2PasswordHasher().hash(password),
        ],
      );
    }
    await db.query(
      `INSERT INTO auth_session (id, subject_kind, merchant_admin_id, customer_id, family_id, refresh_token_hash, expires_at)
       VALUES ($1, $2, $3, $4, $1, $5, now() + interval '1 hour')`,
      [
        sessionId,
        kind,
        kind === 'MERCHANT_ADMIN' ? subject.id : null,
        kind === 'CUSTOMER' ? subject.id : null,
        hash(sessionId),
      ],
    );
    if (ready) {
      await db.query(
        `INSERT INTO wallet (id, address, key_ref, owner_kind, owner_id, status, live_at)
         VALUES ($1, $2, 'test-wallet', $3, $4, 'LIVE', now())`,
        [
          `wal_${suffix}`,
          walletAddress,
          kind === 'CUSTOMER' ? 'CUSTOMER' : 'MERCHANT',
          ownerId,
        ],
      );
    }
    return { subject, ownerId, sessionId, walletAddress };
  }

  async function seedType(typeId: string, contractAddress: string) {
    const id = `ct_${randomUUID()}`;
    couponTypeIds.push(id);
    await db.query(
      `INSERT INTO coupon_type (id, merchant_id, name, name_normalized, face_value, total_supply, starts_at, expires_at)
       VALUES ($1, $2, $1, lower($1), '1', 100, now() - interval '1 day', now() + interval '30 days')`,
      [id, merchant.ownerId],
    );
    await db.query(
      `INSERT INTO coupon_type_chain (coupon_type_id, contract_address, chain_type_id, deployed_block, deployed_tx_hash)
       VALUES ($1, $2, $3, 1, $4)`,
      [id, contractAddress, typeId, '0x' + randomBytes(32).toString('hex')],
    );
  }

  beforeAll(async () => {
    app = await testApp(true);
    db = app.get(DataSource);
    merchant = await seedWallet('MERCHANT_ADMIN');
    customer = await seedWallet('CUSTOMER');
    noWallet = await seedWallet('MERCHANT_ADMIN', false);
    await seedType('1', couponContractAddress);
    await seedType(maxTypeId, couponContractAddress);
    await seedType('2', address());
  }, 20_000);

  afterAll(async () => {
    try {
      if (!db) return;
      const merchantIds = fixtures
        .filter(({ subject }) => subject.kind === 'MERCHANT_ADMIN')
        .map(({ ownerId }) => ownerId);
      const customerIds = fixtures
        .filter(({ subject }) => subject.kind === 'CUSTOMER')
        .map(({ ownerId }) => ownerId);
      const idempotencyScopes = fixtures.map(
        ({ subject }) =>
          'user:' +
          subject.kind +
          ':' +
          subject.id +
          ':POST:/v1/coupons/redeem',
      );
      await db.query('DELETE FROM idempotency_key WHERE scope = ANY($1)', [
        idempotencyScopes,
      ]);
      const walletScopes = [
        ...merchantIds.map((id) => 'merchant:' + id),
        ...customerIds.map((id) => 'customer:' + id),
      ];
      await db.query(
        'DELETE FROM coupon_redeem_rate_window WHERE actor_scope = ANY($1)',
        [walletScopes],
      );
      await db.query('DELETE FROM operation WHERE actor_scope = ANY($1)', [
        walletScopes,
      ]);
      await db.query(
        'DELETE FROM coupon_type_chain WHERE coupon_type_id = ANY($1)',
        [couponTypeIds],
      );
      await db.query('DELETE FROM coupon_type WHERE id = ANY($1)', [
        couponTypeIds,
      ]);
      await db.query('DELETE FROM wallet WHERE owner_id = ANY($1)', [
        [...merchantIds, ...customerIds],
      ]);
      await db.query('DELETE FROM login_attempt WHERE identifier_hash = $1', [
        hash(email),
      ]);
      await db.query('DELETE FROM auth_event WHERE subject_id = ANY($1)', [
        fixtures.map(({ subject }) => subject.id),
      ]);
      await db.query(
        'DELETE FROM auth_session WHERE merchant_admin_id = ANY($1) OR customer_id = ANY($2)',
        [fixtures.map(({ subject }) => subject.id), customerIds],
      );
      await db.query('DELETE FROM merchant_admin WHERE merchant_id = ANY($1)', [
        merchantIds,
      ]);
      await db.query('DELETE FROM merchant WHERE id = ANY($1)', [merchantIds]);
      await db.query('DELETE FROM customer WHERE id = ANY($1)', [customerIds]);
      await db.query('DELETE FROM otp_challenge WHERE id = ANY($1)', [
        customerIds.map((id) => `ch_${id}`),
      ]);
    } finally {
      await app?.close();
    }
  });

  function submit(
    token: string,
    key = randomUUID(),
    body: object = { typeId: '1' },
    route = path,
  ) {
    return request(app.getHttpServer())
      .post(route)
      .set('Authorization', 'Bearer ' + token)
      .set('Idempotency-Key', key)
      .send(body);
  }

  async function expectNoReservation(key: string) {
    expect(
      await db.query('SELECT id FROM idempotency_key WHERE key = $1', [key]),
    ).toEqual([]);
  }

  it('documents an authenticated request for one type and one queued operation', () => {
    const spec = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().addBearerAuth().build(),
    );
    for (const route of [path, alias]) {
      expect(spec.paths[route]?.post).toMatchObject({
        security: [{ bearer: [] }],
        parameters: expect.arrayContaining([
          expect.objectContaining({ name: 'Idempotency-Key', required: true }),
        ]),
        requestBody: {
          content: {
            'application/json': {
              schema: { required: ['typeId'], additionalProperties: false },
            },
          },
        },
        responses: {
          '202': {},
          '429': {
            headers: { 'Retry-After': { schema: { type: 'integer' } } },
          },
        },
      });
    }
  });

  it('shares the redemption budget across API instances and permits saved retries at the limit', async () => {
    const owner = await seedWallet('CUSTOMER');
    const anotherOwner = await seedWallet('CUSTOMER');
    const token = await signer.sign(
      owner.subject,
      owner.sessionId,
      tokenTtlSeconds,
    );
    const anotherToken = await signer.sign(
      anotherOwner.subject,
      anotherOwner.sessionId,
      tokenTtlSeconds,
    );
    const first = await testApp(true, 2);
    let second: INestApplication | undefined;
    try {
      second = await testApp(true, 2);
      const send = (
        instance: INestApplication,
        route: string,
        access: string,
        key: string,
      ) =>
        request(instance.getHttpServer())
          .post(route)
          .set('Authorization', 'Bearer ' + access)
          .set('Idempotency-Key', key)
          .send({ typeId: '1' });
      const results = await Promise.all(
        Array.from({ length: 6 }, async (_, index) => {
          const key = randomUUID();
          const response = await send(
            index % 2 ? first : second,
            index % 2 ? path : alias,
            token,
            key,
          );
          return { key, response };
        }),
      );
      const accepted = results.filter(
        ({ response }) => response.status === 202,
      );
      const limited = results.filter(({ response }) => response.status === 429);
      expect(accepted).toHaveLength(2);
      expect(limited).toHaveLength(4);
      for (const { key, response } of limited) {
        expect(response.body.error.code).toBe('RATE_LIMITED');
        const retry = Number(response.headers['retry-after']);
        expect(retry).toBeGreaterThanOrEqual(1);
        expect(retry).toBeLessThanOrEqual(60);
        await expectNoReservation(key);
      }

      const scope = 'customer:' + owner.ownerId;
      const operations = await db.query(
        'SELECT o.id FROM operation o JOIN outbox b ON b.operation_id = o.id WHERE actor_scope = $1',
        [scope],
      );
      expect(operations.map(({ id }) => id).sort()).toEqual(
        accepted.map(({ response }) => response.body.operationId).sort(),
      );
      await send(second, alias, token, accepted[0].key).expect(
        202,
        accepted[0].response.body,
      );
      await send(second, alias, anotherToken, randomUUID()).expect(202);

      await db.query(
        "UPDATE coupon_redeem_rate_window SET started_at = now() - interval '61 seconds' WHERE actor_scope = $1",
        [scope],
      );
      await send(first, path, token, limited[0].key).expect(202);
      const [nextWindow] = await db.query(
        'SELECT accepted_count FROM coupon_redeem_rate_window WHERE actor_scope = $1',
        [scope],
      );
      expect(nextWindow.accepted_count).toBe(1);
    } finally {
      await second?.close();
      await first.close();
    }
  });

  it('returns 401 for missing, invalid, expired and mismatched issuer or audience tokens', async () => {
    await request(app.getHttpServer())
      .post(path)
      .send({ typeId: '1' })
      .expect(401);
    const signingKey = keys.privateKey;
    const validToken = await signer.sign(
      merchant.subject,
      merchant.sessionId,
      tokenTtlSeconds,
    );
    const stale = jest
      .spyOn(Date, 'now')
      .mockReturnValue(Date.now() - 3_600_000);
    let expired: string;
    try {
      expired = await signer.sign(
        merchant.subject,
        merchant.sessionId,
        tokenTtlSeconds,
      );
    } finally {
      stale.mockRestore();
    }
    for (const token of [
      validToken + 'invalid',
      expired,
      await new LocalPemTokenSigner(signingKey).sign(
        merchant.subject,
        merchant.sessionId,
        tokenTtlSeconds,
      ),
      await new LocalPemTokenSigner(signingKey, {
        ...binding,
        issuer: 'other.test',
      }).sign(merchant.subject, merchant.sessionId, tokenTtlSeconds),
      await new LocalPemTokenSigner(signingKey, {
        ...binding,
        audience: 'other.test',
      }).sign(merchant.subject, merchant.sessionId, tokenTtlSeconds),
    ]) {
      const key = randomUUID();
      await submit(token, key).expect(401);
      await expectNoReservation(key);
    }
  });

  it('rejects extra fields including another wallet, invalid uint256 and a missing key', async () => {
    const token = await signer.sign(
      merchant.subject,
      merchant.sessionId,
      tokenTtlSeconds,
    );
    await request(app.getHttpServer())
      .post(path)
      .set('Authorization', 'Bearer ' + token)
      .send({ typeId: '1' })
      .expect(400)
      .expect(({ body }) =>
        expect(body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED'),
      );
    for (const body of [
      {},
      { typeId: 1 },
      { typeId: '0' },
      { typeId: '01' },
      { typeId: '+1' },
      { typeId: (1n << 256n).toString() },
      { typeId: '1', walletAddress: customer.walletAddress },
      { typeId: '1', amount: '2' },
      { typeId: '1', couponCode: 'XXXX-XXXX-XXXX' },
    ]) {
      const key = randomUUID();
      await submit(token, key, body)
        .expect(400)
        .expect(({ body }) =>
          expect(body.error.code).toBe('VALIDATION_FAILED'),
        );
      await expectNoReservation(key);
    }
  });

  it('rejects a missing wallet, cross-user session and mismatched merchant claim without queueing', async () => {
    for (const token of [
      await signer.sign(noWallet.subject, noWallet.sessionId, tokenTtlSeconds),
      await signer.sign(merchant.subject, customer.sessionId, tokenTtlSeconds),
      await signer.sign(
        { ...merchant.subject, merchantId: noWallet.ownerId },
        merchant.sessionId,
        tokenTtlSeconds,
      ),
    ]) {
      const key = randomUUID();
      await submit(token, key)
        .expect(403)
        .expect(({ body }) => expect(body.error.code).toBe('WALLET_FORBIDDEN'));
      await expectNoReservation(key);
    }
  });

  it('admits the login wallet exactly once for 20 concurrent requests on both paths', async () => {
    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password })
      .expect(200);
    const key = randomUUID();
    const replies = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        submit(
          login.body.accessToken,
          key,
          { typeId: '1' },
          i % 2 ? path : alias,
        ).expect(202),
      ),
    );
    const accepted = replies[0].body;
    for (const reply of replies) expect(reply.body).toEqual(accepted);
    expect(accepted).toEqual({
      operationId: expect.stringMatching(/^op_/),
      typeId: '1',
      amount: '1',
      status: 'PENDING',
    });
    const rows = await db.query(
      `SELECT o.actor_scope, o.subject_id, o.payload, q.payload AS queued, q.topic, s.name, e.actor
         FROM operation o JOIN outbox q ON q.operation_id = o.id
         JOIN operation_step s ON s.operation_id = o.id
         JOIN operation_event e ON e.operation_id = o.id WHERE o.id = $1`,
      [accepted.operationId],
    );
    const payload = {
      method: 'redeemFrom',
      chainId,
      couponContractAddress,
      walletAddress: merchant.walletAddress,
      typeId: '1',
      amount: '1',
    };
    expect(rows).toEqual([
      {
        actor_scope: 'merchant:' + merchant.ownerId,
        subject_id: couponTypeIds[0],
        payload,
        queued: payload,
        topic: 'coupon.redeem.v1',
        name: 'redeemFrom',
        actor: 'MERCHANT_ADMIN',
      },
    ]);
    const [totals] = await db.query(
      "SELECT count(*)::int AS count FROM operation WHERE kind = 'COUPON_REDEEM' AND actor_scope = $1",
      ['merchant:' + merchant.ownerId],
    );
    expect(totals.count).toBe(1);
    await submit(login.body.accessToken, key, { typeId: maxTypeId })
      .expect(409)
      .expect(({ body }) =>
        expect(body.error.code).toBe('IDEMPOTENCY_KEY_REUSED'),
      );
    const cookies = login.headers['set-cookie'] as unknown as string[];
    const cookie = cookies
      .find((entry) => entry.startsWith('refresh_token='))
      ?.split(';')[0];
    if (!cookie) throw new Error('Login did not return a refresh cookie');
    const refresh = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Cookie', cookie)
      .expect(201);
    await submit(refresh.body.accessToken, key).expect(202, accepted);
    await submit(login.body.accessToken, key).expect(403);
  });

  it('admits a customer session with a uint256 type and allows another key for the same holder and type', async () => {
    const token = await signer.sign(
      customer.subject,
      customer.sessionId,
      tokenTtlSeconds,
    );
    const first = await submit(token, randomUUID(), {
      typeId: maxTypeId,
    }).expect(202);
    const second = await submit(token, randomUUID(), {
      typeId: maxTypeId,
    }).expect(202);
    expect(first.body.typeId).toBe(maxTypeId);
    expect(second.body.operationId).not.toBe(first.body.operationId);
    const [row] = await db.query(
      'SELECT actor_scope, payload FROM operation WHERE id = $1',
      [first.body.operationId],
    );
    expect(row).toMatchObject({
      actor_scope: 'customer:' + customer.ownerId,
      payload: {
        walletAddress: customer.walletAddress,
        typeId: maxTypeId,
        amount: '1',
      },
    });
  });

  it('rejects a type from another deployment and prevents replay after a wallet change', async () => {
    const token = await signer.sign(
      customer.subject,
      customer.sessionId,
      tokenTtlSeconds,
    );
    const unknownKey = randomUUID();
    await submit(token, unknownKey, { typeId: '2' })
      .expect(404)
      .expect(({ body }) =>
        expect(body.error.code).toBe('COUPON_TYPE_NOT_FOUND'),
      );
    await expectNoReservation(unknownKey);
    const key = randomUUID();
    await submit(token, key).expect(202);
    await db.query(
      "UPDATE wallet SET address = $1 WHERE owner_kind = 'CUSTOMER' AND owner_id = $2",
      [address(), customer.ownerId],
    );
    try {
      await submit(token, key)
        .expect(409)
        .expect(({ body }) =>
          expect(body.error.code).toBe('IDEMPOTENCY_KEY_REUSED'),
        );
    } finally {
      await db.query(
        "UPDATE wallet SET address = $1 WHERE owner_kind = 'CUSTOMER' AND owner_id = $2",
        [customer.walletAddress, customer.ownerId],
      );
    }
  });

  it('rolls back the quota, reservation and operation when enqueue fails and lets the client retry', async () => {
    const token = await signer.sign(
      customer.subject,
      customer.sessionId,
      tokenTtlSeconds,
    );
    const key = randomUUID();
    const scope = 'customer:' + customer.ownerId;
    const readBudget = () =>
      db.query(
        'SELECT started_at, accepted_count FROM coupon_redeem_rate_window WHERE actor_scope = $1',
        [scope],
      );
    const budget = await readBudget();
    const [before] = await db.query(
      'SELECT count(*)::int AS count FROM operation WHERE actor_scope = $1',
      [scope],
    );
    await db.query(`
      CREATE FUNCTION fail_redeem_test_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'test-only failure';
      END $$;
      CREATE TRIGGER fail_redeem_test_outbox BEFORE INSERT ON outbox
      FOR EACH ROW WHEN (NEW.topic = 'coupon.redeem.v1' AND NEW.payload->>'walletAddress' = '${customer.walletAddress}')
      EXECUTE FUNCTION fail_redeem_test_outbox();
    `);
    try {
      await submit(token, key)
        .expect(500)
        .expect(({ body }) => expect(body.error.code).toBe('internal_error'));
      await expectNoReservation(key);
      const [after] = await db.query(
        'SELECT count(*)::int AS count FROM operation WHERE actor_scope = $1',
        [scope],
      );
      expect(after.count).toBe(before.count);
      expect(await readBudget()).toEqual(budget);
    } finally {
      await db.query(
        'DROP TRIGGER fail_redeem_test_outbox ON outbox; DROP FUNCTION fail_redeem_test_outbox();',
      );
    }
    await submit(token, key).expect(202);
  });

  it('keeps admission disabled by default for both routes', async () => {
    const disabled = await testApp(false);
    try {
      const token = await signer.sign(
        merchant.subject,
        merchant.sessionId,
        tokenTtlSeconds,
      );
      for (const route of [path, alias]) {
        const key = randomUUID();
        await request(disabled.getHttpServer())
          .post(route)
          .set('Authorization', 'Bearer ' + token)
          .set('Idempotency-Key', key)
          .send({ typeId: '1' })
          .expect(503)
          .expect(({ body }) =>
            expect(body.error.code).toBe('REDEEM_UNAVAILABLE'),
          );
        await expectNoReservation(key);
      }
    } finally {
      await disabled.close();
    }
  });

  it('reports an unfinished key for the same authenticated wallet and deployment', async () => {
    const key = randomUUID();
    const token = await signer.sign(
      customer.subject,
      customer.sessionId,
      tokenTtlSeconds,
    );
    const fingerprint = hash(
      JSON.stringify({
        amount: '1',
        chainId,
        couponContractAddress,
        typeId: '1',
        walletAddress: customer.walletAddress,
      }),
    );
    await db.query(
      `INSERT INTO idempotency_key (id, scope, key, fingerprint, expires_at)
       VALUES ($1, $2, $3, $4, now() + interval '1 hour')`,
      [
        randomUUID(),
        `user:CUSTOMER:${customer.subject.id}:POST:/v1/coupons/redeem`,
        key,
        fingerprint,
      ],
    );
    await submit(token, key)
      .expect(409)
      .expect(({ body }) =>
        expect(body.error.code).toBe('IDEMPOTENCY_KEY_IN_PROGRESS'),
      );
  });

  it('keeps legacy per-code checks and rejects malformed type-level operations', async () => {
    const sql = `INSERT INTO operation (id, actor_scope, kind, subject_id, payload)
                 VALUES ($1, $2, 'COUPON_REDEEM', $3, $4)`;
    const scope = `merchant:${merchant.ownerId}`;
    await expect(
      db.query(sql, [randomUUID(), scope, 'missing-code', '{}']),
    ).rejects.toMatchObject({
      driverError: { code: '23514', constraint: 'trg_redeem_admissible' },
    });
    await expect(
      db.query(sql, [
        randomUUID(),
        scope,
        couponTypeIds[0],
        JSON.stringify({
          method: 'redeemFrom',
          chainId,
          couponContractAddress,
          walletAddress: merchant.walletAddress,
          amount: '2',
          typeId: '1',
        }),
      ]),
    ).rejects.toMatchObject({
      driverError: {
        code: '23514',
        constraint: 'ck_coupon_type_redeem_payload',
      },
    });
  });
});
