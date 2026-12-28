import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@app/config';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { anonScopeForEmail } from '../src/idempotency/idempotency-scope';
import { canonicalJson } from '../src/idempotency/idempotency-request';
import { sha256Hex } from '../src/common/hash.util';

const route = '/api/v1/merchants';
const password = 'fixture-only-password-123';
const fixture = () => ({
  name: 'BE-0302 ' + randomUUID(),
  admin: {
    email: randomUUID() + '@example.test',
    password,
    displayName: 'Fixture Admin',
  },
});

describe('Merchant signup (PostgreSQL e2e)', () => {
  let app: INestApplication;
  let db: DataSource;
  const fixtureNames: string[] = [];
  const scopes: string[] = [];
  const registeredAdminIds: string[] = [];
  const registeredEmails: string[] = [];

  function signup(body: ReturnType<typeof fixture>, key?: string) {
    const scope = anonScopeForEmail(body.admin.email.trim().toLowerCase());
    fixtureNames.push(body.name.trim());
    scopes.push(scope);
    const post = request(app.getHttpServer()).post(route);
    return (key === undefined ? post : post.set('Idempotency-Key', key)).send(
      body,
    );
  }

  async function counts(scope: string, name: string) {
    const [result] = await db.query(
      `SELECT
        (SELECT count(*)::int FROM merchant WHERE name = $2) AS merchants,
        (SELECT count(*)::int FROM merchant_admin a JOIN merchant m ON m.id = a.merchant_id WHERE m.name = $2) AS admins,
        (SELECT count(*)::int FROM wallet w JOIN merchant m ON m.id = w.owner_id WHERE m.name = $2 AND w.owner_kind = 'MERCHANT') AS wallets,
        (SELECT count(*)::int FROM operation WHERE actor_scope = $1) AS operations,
        (SELECT count(*)::int FROM operation_step s JOIN operation o ON o.id = s.operation_id WHERE o.actor_scope = $1) AS steps,
        (SELECT count(*)::int FROM operation_event e JOIN operation o ON o.id = e.operation_id WHERE o.actor_scope = $1) AS events,
        (SELECT count(*)::int FROM outbox o JOIN operation p ON p.id = o.operation_id WHERE p.actor_scope = $1) AS outbox,
        (SELECT count(*)::int FROM idempotency_key WHERE scope = $1) AS keys`,
      [scope, name],
    );
    return result;
  }

  beforeAll(async () => {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      MERCHANT_SIGNUP_IP_LIMIT: '100',
      MERCHANT_WALLET_KMS_REGION: undefined,
    });
    try {
      const fixtureModule = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      app = fixtureModule.createNestApplication();
    } finally {
      env.restore();
    }
    await app.init();
    db = app.get(DataSource);
  });

  afterEach(async () => {
    await db.query(
      'DELETE FROM idempotency_key WHERE scope = ANY($1::text[])',
      [scopes],
    );
    await db.query(
      'DELETE FROM operation WHERE actor_scope = ANY($1::text[])',
      [scopes.splice(0)],
    );
    if (registeredEmails.length > 0) {
      const idHashes = registeredEmails
        .splice(0)
        .map((e) => sha256Hex(e.trim().toLowerCase()));
      await db.query(
        'DELETE FROM login_lockout WHERE identifier_hash = ANY($1::text[])',
        [idHashes],
      );
      await db.query(
        'DELETE FROM login_attempt WHERE identifier_hash = ANY($1::text[])',
        [idHashes],
      );
    }
    if (registeredAdminIds.length > 0) {
      const adminIds = registeredAdminIds.splice(0);
      await db.query(
        'DELETE FROM auth_event WHERE subject_id = ANY($1::text[])',
        [adminIds],
      );
      await db.query(
        'DELETE FROM auth_session WHERE merchant_admin_id = ANY($1::text[]) AND parent_id IS NOT NULL',
        [adminIds],
      );
      await db.query(
        'DELETE FROM auth_session WHERE merchant_admin_id = ANY($1::text[])',
        [adminIds],
      );
      await db.query('DELETE FROM merchant_admin WHERE id = ANY($1::text[])', [
        adminIds,
      ]);
    }
    const names = fixtureNames.splice(0);
    await db.query(
      "DELETE FROM wallet WHERE owner_kind = 'MERCHANT' AND owner_id IN (SELECT id FROM merchant WHERE name = ANY($1::text[]))",
      [names],
    );
    await db.query(
      'DELETE FROM merchant_admin WHERE merchant_id IN (SELECT id FROM merchant WHERE name = ANY($1::text[]))',
      [names],
    );
    await db.query('DELETE FROM merchant WHERE name = ANY($1::text[])', [
      names,
    ]);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('creates one signup for 20 concurrent requests and replays the 201 after completion', async () => {
    const body = fixture();
    const key = randomUUID();
    const responses = await Promise.all(
      Array.from({ length: 20 }, () => signup(body, key)),
    );
    const first = responses.find(({ status }) => status === 201);
    if (!first)
      throw new Error(
        'Expected a successful signup among concurrent requests.',
      );
    for (const response of responses) {
      if (response.status === 201) {
        expect(response.body).toEqual(first.body);
      } else {
        expect(response.status).toBe(409);
        expect(response.body.error.code).toBe('IDEMPOTENCY_KEY_IN_PROGRESS');
      }
    }
    const replay = await signup(body, key).expect(201);
    expect(replay.body).toEqual(first.body);
    expect(replay.headers.location).toBe(route + '/' + first.body.merchantId);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.body.status).toBe('PENDING');
    expect(first.body.provisioning.status).toBe('PENDING');

    const scope = anonScopeForEmail(body.admin.email);
    expect(await counts(scope, body.name)).toEqual({
      merchants: 1,
      admins: 1,
      wallets: 1,
      operations: 1,
      steps: 2,
      events: 1,
      outbox: 1,
      keys: 1,
    });
    const [saved] = await db.query(
      `SELECT a.password_hash, i.fingerprint, i.operation_id, e.seq, e.from_status,
              q.topic, q.payload, w.key_ref, w.kms_key_ref
       FROM idempotency_key i JOIN operation o ON i.operation_id = o.id
       JOIN operation_event e ON e.operation_id = o.id
       JOIN outbox q ON q.operation_id = o.id
       JOIN merchant_admin a ON a.merchant_id = o.subject_id
       JOIN wallet w ON w.owner_id = o.subject_id AND w.owner_kind = 'MERCHANT'
       WHERE i.scope = $1 AND i.key = $2`,
      [scope, key],
    );
    expect(saved).toMatchObject({
      password_hash: expect.stringMatching(/^\$argon2id\$/),
      fingerprint: sha256Hex(
        canonicalJson({
          name: body.name,
          email: body.admin.email,
          displayName: body.admin.displayName,
        }),
      ),
      operation_id: first.body.provisioning.operationId,
      seq: 1,
      from_status: null,
      topic: 'merchant.provision.v1',
      payload: {
        merchantId: first.body.merchantId,
        walletAddress: first.body.wallet.address,
      },
      key_ref: expect.stringMatching(/^mock-kms:\/\/merchant\//),
      kms_key_ref: null,
    });
    expect(JSON.stringify(first.body)).not.toContain(password);

    const conflict = await signup(
      { ...body, admin: { ...body.admin, password: 'different-password-456' } },
      key,
    ).expect(409);
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  }, 20_000);

  it('preserves replay of signup records written by the old NestJS implementation', async () => {
    const body = fixture();
    const key = randomUUID();
    const fresh = await signup(body, key).expect(201);
    const scope = anonScopeForEmail(body.admin.email);
    await db.query(
      'UPDATE idempotency_key SET fingerprint = $3, operation_id = NULL WHERE scope = $1 AND key = $2',
      [scope, key, sha256Hex(canonicalJson(body))],
    );
    const replay = await signup(body, key).expect(201);
    expect(replay.body).toEqual(fresh.body);
  });

  it('maps invalid input and duplicate normalized emails without writing a second signup', async () => {
    const body = fixture();
    expect((await signup(body).expect(400)).body.error.code).toBe(
      'IDEMPOTENCY_KEY_REQUIRED',
    );
    expect((await signup(body, 'short').expect(400)).body.error.code).toBe(
      'VALIDATION_FAILED',
    );
    expect(
      (await signup({ ...body, name: '   ' }, randomUUID()).expect(400)).body
        .error.code,
    ).toBe('VALIDATION_FAILED');
    const unknown = request(app.getHttpServer())
      .post(route)
      .set('Idempotency-Key', randomUUID());
    await unknown
      .send({ ...body, admin: { ...body.admin, role: 'PLATFORM_ADMIN' } })
      .expect(400);

    const other = {
      ...fixture(),
      admin: {
        ...body.admin,
        email: ' ' + body.admin.email.toUpperCase() + ' ',
      },
    };
    await signup(body, randomUUID()).expect(201);
    const duplicate = await signup(other, randomUUID()).expect(409);
    expect(duplicate.body.error.code).toBe('EMAIL_TAKEN');
    expect(
      (await counts(anonScopeForEmail(body.admin.email), other.name)).merchants,
    ).toBe(0);
  });

  it('rolls back the entire signup if outbox enqueue fails and allows a retry', async () => {
    const body = fixture();
    const key = randomUUID();
    const scope = anonScopeForEmail(body.admin.email);
    await db.query(`CREATE FUNCTION be0302_test_fail_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Fixture rejected outbox'; END $$;
      CREATE TRIGGER be0302_test_fail_outbox BEFORE INSERT ON outbox
      FOR EACH ROW WHEN (NEW.topic = 'merchant.provision.v1')
      EXECUTE FUNCTION be0302_test_fail_outbox();`);
    try {
      const response = await signup(body, key).expect(503);
      expect(response.body.error.code).toBe('SIGNUP_UNAVAILABLE');
      expect(await counts(scope, body.name)).toEqual({
        merchants: 0,
        admins: 0,
        wallets: 0,
        operations: 0,
        steps: 0,
        events: 0,
        outbox: 0,
        keys: 0,
      });
    } finally {
      await db.query(
        'DROP TRIGGER be0302_test_fail_outbox ON outbox; DROP FUNCTION be0302_test_fail_outbox();',
      );
    }
    await signup(body, key).expect(201);
  });

  it('enforces important onboarding invariants in PostgreSQL', async () => {
    const body = fixture();
    const result = await signup(body, randomUUID()).expect(201);
    const {
      merchantId,
      admin: { adminId },
      provisioning: { operationId },
    } = result.body;
    await expect(
      db.query(
        "UPDATE merchant_admin SET password_hash = 'plaintext' WHERE id = $1",
        [adminId],
      ),
    ).rejects.toThrow(/ck_admin_password_hash/);
    await expect(
      db.query("UPDATE merchant SET status = 'ACTIVE' WHERE id = $1", [
        merchantId,
      ]),
    ).rejects.toThrow(/ck_merchant_active/);
    await expect(
      db.query(
        "INSERT INTO operation (id, kind, actor_scope, subject_id, payload) VALUES ($1,'MERCHANT_PROVISION',$2,$3,'{}')",
        [randomUUID(), anonScopeForEmail(body.admin.email), merchantId],
      ),
    ).rejects.toThrow(/uq_provision_inflight/);
    await expect(
      db.query(
        "INSERT INTO outbox (id, operation_id, topic, payload) VALUES ($1,$2,'merchant.provision','{}')",
        [randomUUID(), operationId],
      ),
    ).rejects.toThrow(/ck_outbox_topic_version/);
  });

  it('returns Retry-After and creates no signup when the peer budget is exhausted', async () => {
    const limit = jest
      .spyOn(app.get(ConfigService), 'merchantSignupIpLimit', 'get')
      .mockReturnValue(1);
    try {
      await signup(fixture(), randomUUID());
      const body = fixture();
      const limited = await signup(body, randomUUID()).expect(429);
      expect(limited.body.error.code).toBe('RATE_LIMITED');
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      expect(
        (await counts(anonScopeForEmail(body.admin.email), body.name))
          .merchants,
      ).toBe(0);
    } finally {
      limit.mockRestore();
    }
  });

  it('publishes the idempotency header, signup body, and 201 response in OpenAPI', () => {
    const document = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().build(),
    );
    const operation = document.paths[route].post;
    expect(operation.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'Idempotency-Key',
          in: 'header',
          required: true,
        }),
      ]),
    );
    expect(operation.responses['201']).toHaveProperty('headers.Location');
    expect(
      document.components?.schemas?.CreateMerchantAdminRequestDto,
    ).toMatchObject({
      properties: { password: { writeOnly: true } },
    });
  });

  it('binds a merchant for an authenticated unbound admin, replays idempotently, rejects extra fields and second shop, and refreshes with merchantId', async () => {
    const badBearer = await request(app.getHttpServer())
      .post(route)
      .set('Authorization', 'Bearer invalid-token')
      .set('Idempotency-Key', randomUUID())
      .send({ name: 'Should Reject' })
      .expect(401);
    expect(badBearer.body.error.code).toBe('UNAUTHENTICATED');

    const regEmail = `bind-${randomUUID()}@example.test`;
    registeredEmails.push(regEmail);
    const reg = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        email: regEmail,
        password,
        displayName: 'Authenticated Owner',
      })
      .expect(201);
    const adminId: string = reg.body.adminId;
    registeredAdminIds.push(adminId);

    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: regEmail, password })
      .expect(200);
    const bearer = `Bearer ${login.body.accessToken}`;
    const refreshCookie = (
      login.headers['set-cookie'] as unknown as string[]
    ).find((c) => c.startsWith('refresh_token='));
    if (!refreshCookie) {
      throw new Error('Expected refresh_token cookie');
    }

    const withAdminField = await request(app.getHttpServer())
      .post(route)
      .set('Authorization', bearer)
      .set('Idempotency-Key', randomUUID())
      .send({
        name: 'Shop With Admin Field',
        admin: { email: regEmail, password, displayName: 'No' },
      })
      .expect(400);
    expect(withAdminField.body.error.code).toBe('VALIDATION_FAILED');

    const shopName = 'BE-0305v5 ' + randomUUID();
    const key = randomUUID();
    const scope = `merchant_admin:${adminId}`;
    fixtureNames.push(shopName);
    scopes.push(scope);

    const created = await request(app.getHttpServer())
      .post(route)
      .set('Authorization', bearer)
      .set('Idempotency-Key', key)
      .send({ name: shopName })
      .expect(201);
    const merchantActorScope = `merchant:${created.body.merchantId}`;
    scopes.push(merchantActorScope);

    expect(created.headers.location).toBe(
      route + '/' + created.body.merchantId,
    );
    expect(created.headers['cache-control']).toBe('no-store');
    expect(created.body).toMatchObject({
      name: shopName,
      status: 'PENDING',
      admin: { adminId, email: regEmail },
      wallet: { address: expect.stringMatching(/^0x[0-9a-f]{40}$/) },
      provisioning: { status: 'PENDING' },
    });

    expect(await counts(merchantActorScope, shopName)).toEqual({
      merchants: 1,
      admins: 1,
      wallets: 1,
      operations: 1,
      steps: 2,
      events: 1,
      outbox: 1,
      keys: 0,
    });
    const [keyRow] = await db.query(
      'SELECT count(*)::int AS keys FROM idempotency_key WHERE scope = $1 AND key = $2',
      [scope, key],
    );
    expect(keyRow.keys).toBe(1);

    const replay = await request(app.getHttpServer())
      .post(route)
      .set('Authorization', bearer)
      .set('Idempotency-Key', key)
      .send({ name: shopName })
      .expect(201);
    expect(replay.body).toEqual(created.body);

    const reusedDifferentName = await request(app.getHttpServer())
      .post(route)
      .set('Authorization', bearer)
      .set('Idempotency-Key', key)
      .send({ name: shopName + ' Changed' })
      .expect(409);
    expect(reusedDifferentName.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');

    const secondShop = await request(app.getHttpServer())
      .post(route)
      .set('Authorization', bearer)
      .set('Idempotency-Key', randomUUID())
      .send({ name: 'Second Shop ' + randomUUID() })
      .expect(409);
    expect(secondShop.body.error.code).toBe('MERCHANT_ALREADY_EXISTS');

    const refreshed = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Cookie', refreshCookie.split(';')[0]);
    expect(refreshed.status).toBe(200);
    expect(refreshed.headers['set-cookie']).toEqual(
      expect.arrayContaining([expect.stringContaining('Max-Age=2592000')]),
    );

    const [, payloadB64] = (refreshed.body.accessToken as string).split('.');
    const claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString());
    expect(claims.merchantId).toBe(created.body.merchantId);
  });
});
