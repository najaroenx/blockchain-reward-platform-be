import { createHash, randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { MerchantAdminEntity } from '@app/database';
import { Argon2PasswordHasher } from '../src/auth/infrastructure/hashing/argon2-password-hasher';
import { AppModule } from './../src/app.module';
import { formatThaiDate } from '../src/coupon-types/coupon-type.dto';

const PASSWORD = 'correct-horse-battery-staple';

function shortId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function identifierHash(email: string): string {
  return `0x${createHash('sha256').update(email).digest('hex')}`;
}

function extractRefreshCookie(setCookieHeader: string[] | undefined): string {
  const cookie = (setCookieHeader ?? []).find((c) =>
    c.startsWith('refresh_token='),
  );
  expect(cookie).toBeDefined();
  const value = cookie!.split(';')[0].split('=')[1];
  return decodeURIComponent(value);
}

async function createAuthApp(overrides: NodeJS.ProcessEnv = {}) {
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    COUPON_JWT_PUBLIC_KEY_FILE: undefined,
    COUPON_JWT_ISSUER: undefined,
    COUPON_JWT_AUDIENCE: undefined,
    TRUSTED_PROXY_ADDRESSES: undefined,
    ...overrides,
  });
  try {
    const fixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    return fixture.createNestApplication();
  } finally {
    env.restore();
  }
}

describe('Auth (e2e)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let merchantId: string;
  let adminId: string;
  const email = `owner-${randomUUID()}@shop.co.th`;
  const unknownEmail = `unknown-${randomUUID()}@shop.co.th`;
  const lockedEmail = `locked-${randomUUID()}@shop.co.th`;
  const limitedEmail = `limited-${randomUUID()}@shop.co.th`;

  beforeAll(async () => {
    app = await createAuthApp();
    await app.init();
    dataSource = app.get(DataSource);

    merchantId = shortId('mch');
    adminId = shortId('adm');
    const hasher = new Argon2PasswordHasher();

    await dataSource.query('INSERT INTO merchant (id, name) VALUES ($1, $2)', [
      merchantId,
      'Test Merchant',
    ]);
    await dataSource.getRepository(MerchantAdminEntity).insert({
      id: adminId,
      merchantId,
      email,
      emailNormalized: email,
      passwordHash: await hasher.hash(PASSWORD),
      displayName: 'Owner',
      disabledAt: null,
      lastLoginAt: null,
    });
  });

  afterAll(async () => {
    const identifiers = [email, unknownEmail, lockedEmail, limitedEmail].map(
      identifierHash,
    );
    await dataSource.query(
      'DELETE FROM login_lockout WHERE identifier_hash = ANY($1)',
      [identifiers],
    );
    await dataSource.query(
      'DELETE FROM login_attempt WHERE identifier_hash = ANY($1)',
      [identifiers],
    );
    await dataSource.query('DELETE FROM auth_event WHERE subject_id = $1', [
      adminId,
    ]);
    await dataSource.query(
      'DELETE FROM auth_session WHERE merchant_admin_id = $1 AND parent_id IS NOT NULL',
      [adminId],
    );
    await dataSource.query(
      'DELETE FROM auth_session WHERE merchant_admin_id = $1',
      [adminId],
    );
    await dataSource.query('DELETE FROM merchant_admin WHERE id = $1', [
      adminId,
    ]);
    await dataSource.query('DELETE FROM merchant WHERE id = $1', [merchantId]);
    await app.close();
  });

  it('documents required login credentials and the retry headers', () => {
    const document = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().build(),
    );
    const login = document.paths['/api/v1/auth/login'].post;

    expect(login?.requestBody).toMatchObject({
      content: {
        'application/json': {
          schema: { $ref: '#/components/schemas/LoginRequestDto' },
        },
      },
    });
    expect(document.components?.schemas?.LoginRequestDto).toMatchObject({
      required: expect.arrayContaining(['email', 'password']),
      properties: {
        email: { type: 'string' },
        password: { type: 'string', writeOnly: true },
      },
    });
    expect(login?.responses?.['200']).toHaveProperty('headers.Set-Cookie');
    for (const status of ['423', '429']) {
      expect(login?.responses?.[status]).toMatchObject({
        headers: { 'Retry-After': { schema: { type: 'integer' } } },
      });
    }
  });

  it('logs in, sets a refresh cookie, and returns a bearer-ready access token', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD });

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body.subject.id).toBe(adminId);
    expect(response.body.subject.merchantStatus).toBe('PENDING');
    expect(response.body.tokenType).toBe('Bearer');
    expect(typeof response.body.accessToken).toBe('string');
    const cookie = response.headers['set-cookie'];
    extractRefreshCookie(cookie as unknown as string[]);
    expect(cookie).toEqual(
      expect.arrayContaining([expect.stringContaining('Max-Age=2592000')]),
    );
  });

  it('accepts Login tokens for coupon types and checks merchant and session state', async () => {
    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD })
      .expect(200);
    const authorization = `Bearer ${login.body.accessToken}`;
    const couponTypes = await request(app.getHttpServer())
      .get('/v1/coupon-types')
      .set('Authorization', authorization)
      .expect(200);
    expect(couponTypes.body).toEqual({ couponTypes: [] });

    const pending = await request(app.getHttpServer())
      .post('/v1/coupon-types')
      .set('Authorization', authorization)
      .set('Idempotency-Key', randomUUID())
      .send({
        name: 'Test coupon type',
        faceValue: '100',
        totalSupply: 1,
        startsAt: formatThaiDate(new Date(Date.now() + 60_000)),
        expiresAt: formatThaiDate(new Date(Date.now() + 120_000)),
      })
      .expect(422);
    expect(pending.body.error.code).toBe('MERCHANT_WALLET_NOT_READY');

    await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Authorization', authorization)
      .expect(204);
    const revoked = await request(app.getHttpServer())
      .get('/v1/coupon-types')
      .set('Authorization', authorization)
      .expect(401);
    expect(revoked.body.error.code).toBe('UNAUTHORIZED');
  });

  it('uses the same credentials error for unknown, wrong, and disabled credentials', async () => {
    const unknown = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: unknownEmail, password: 'whatever' });
    const wrong = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: 'wrong-password' });
    const accounts = dataSource.getRepository(MerchantAdminEntity);
    await accounts.update(adminId, { disabledAt: new Date() });
    try {
      const disabled = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ email, password: PASSWORD })
        .expect(401);
      expect(disabled.body.error).toMatchObject({
        code: wrong.body.error.code,
        message: wrong.body.error.message,
      });
      expect(disabled.headers['set-cookie']).toBeUndefined();
    } finally {
      await accounts.update(adminId, { disabledAt: null });
    }

    expect(unknown.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(unknown.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(typeof unknown.body.error.requestId).toBe('string');
    expect(unknown.body.error.requestId.length).toBeGreaterThan(0);
  });

  it('returns 423 and Retry-After after five failed attempts for an identifier', async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ email: lockedEmail, password: 'wrong-password' })
        .expect(401);
    }

    const locked = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: lockedEmail.toUpperCase(), password: 'wrong-password' })
      .expect(423);

    expect(locked.body.error.code).toBe('ACCOUNT_LOCKED');
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('rotates the refresh token and detects reuse, rejecting with the unified envelope', async () => {
    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD });
    const originalRefreshToken = extractRefreshCookie(
      login.headers['set-cookie'] as unknown as string[],
    );

    const refreshed = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Cookie', `refresh_token=${originalRefreshToken}`);
    expect(refreshed.status).toBe(201);
    const nextRefreshToken = extractRefreshCookie(
      refreshed.headers['set-cookie'] as unknown as string[],
    );
    expect(nextRefreshToken).not.toBe(originalRefreshToken);

    const reused = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Cookie', `refresh_token=${originalRefreshToken}`);
    expect(reused.status).toBe(401);
    expect(reused.body.error.code).toBe('SESSION_COMPROMISED');
    expect(typeof reused.body.error.requestId).toBe('string');

    const childAfterCompromise = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Cookie', `refresh_token=${nextRefreshToken}`);
    expect(childAfterCompromise.status).toBe(401);
    expect(childAfterCompromise.body.error.code).toBe('REFRESH_TOKEN_REVOKED');
  });

  it('requires a bearer token for /sessions and rejects missing/garbage tokens', async () => {
    const noAuth = await request(app.getHttpServer()).get(
      '/api/v1/auth/sessions',
    );
    expect(noAuth.status).toBe(401);

    const garbage = await request(app.getHttpServer())
      .get('/api/v1/auth/sessions')
      .set('Authorization', 'Bearer not-a-real-token');
    expect(garbage.status).toBe(401);
  });

  it('lists sessions, logs out (204 + clears cookie), and revoking all sessions invalidates tokens', async () => {
    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD });
    const accessToken: string = login.body.accessToken;
    const refreshToken = extractRefreshCookie(
      login.headers['set-cookie'] as unknown as string[],
    );

    const sessions = await request(app.getHttpServer())
      .get('/api/v1/auth/sessions')
      .set('Authorization', `Bearer ${accessToken}`);
    expect(sessions.status).toBe(200);
    expect(
      sessions.body.sessions.some(
        (s: { current: boolean }) => s.current === true,
      ),
    ).toBe(true);

    const logout = await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Authorization', `Bearer ${accessToken}`);
    expect(logout.status).toBe(204);
    const clearedCookie = (
      logout.headers['set-cookie'] as unknown as string[]
    )?.find((c) => c.startsWith('refresh_token='));
    expect(clearedCookie).toBeDefined();

    const refreshAfterLogout = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Cookie', `refresh_token=${refreshToken}`);
    expect(refreshAfterLogout.status).toBe(401);
    expect(refreshAfterLogout.body.error.code).toBe('REFRESH_TOKEN_REVOKED');
  });

  it('revoking all sessions invalidates every live refresh token for the admin', async () => {
    const phone = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD });
    const laptop = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD });
    const phoneRefresh = extractRefreshCookie(
      phone.headers['set-cookie'] as unknown as string[],
    );
    const laptopRefresh = extractRefreshCookie(
      laptop.headers['set-cookie'] as unknown as string[],
    );
    const accessToken: string = phone.body.accessToken;

    const revokeAll = await request(app.getHttpServer())
      .delete('/api/v1/auth/sessions')
      .set('Authorization', `Bearer ${accessToken}`);
    expect(revokeAll.status).toBe(204);

    const phoneAfter = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Cookie', `refresh_token=${phoneRefresh}`);
    const laptopAfter = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Cookie', `refresh_token=${laptopRefresh}`);
    expect(phoneAfter.status).toBe(401);
    expect(laptopAfter.status).toBe(401);
  });

  it('admits only the remaining peer budget under concurrent requests', async () => {
    const [{ ipHash }] = await dataSource.query(
      `SELECT ip_hash AS "ipHash" FROM login_attempt
       WHERE identifier_hash = $1 AND succeeded LIMIT 1`,
      [identifierHash(email)],
    );
    const limit = Number(process.env.LOGIN_IP_LIMIT ?? 20);
    const windowSeconds = Number(process.env.LOGIN_IP_WINDOW_SECONDS ?? 60);
    await dataSource.query(
      `INSERT INTO login_attempt (id, identifier_hash, ip_hash, succeeded, failure_code)
       SELECT $1 || position, $2, $3, false, 'PENDING'
       FROM generate_series(1, $4::integer - 1 - (
         SELECT count(*)::integer FROM login_attempt
         WHERE ip_hash = $3 AND created_at > now() - make_interval(secs => $5)
       )) AS position`,
      [
        shortId('la'),
        identifierHash(limitedEmail),
        ipHash,
        limit,
        windowSeconds,
      ],
    );

    const responses = await Promise.all(
      Array.from({ length: 3 }, () =>
        request(app.getHttpServer())
          .post('/api/v1/auth/login')
          .send({ email: limitedEmail, password: 'wrong-password' }),
      ),
    );

    expect(responses.map(({ status }) => status).sort()).toEqual([
      401, 429, 429,
    ]);
    for (const response of responses.filter(({ status }) => status === 429)) {
      expect(response.body.error.code).toBe('RATE_LIMITED');
      expect(Number(response.headers['retry-after'])).toBeGreaterThan(0);
    }

    await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', '192.0.2.10')
      .send({ email: limitedEmail, password: 'wrong-password' })
      .expect(429);
  });

  it('limits each client separately when requests come from a trusted proxy', async () => {
    const proxyApp = await createAuthApp({
      TRUSTED_PROXY_ADDRESSES: '127.0.0.1',
      LOGIN_IP_LIMIT: '1',
    });
    try {
      await proxyApp.init();
      const login = (clientIp: string) =>
        request(proxyApp.getHttpServer())
          .post('/api/v1/auth/login')
          .set('X-Forwarded-For', clientIp)
          .send({ email: limitedEmail, password: 'wrong-password' });

      await login('192.0.2.10').expect(401);
      const limited = await login('192.0.2.10').expect(429);
      expect(limited.body.error.code).toBe('RATE_LIMITED');
      await login('192.0.2.11').expect(401);
    } finally {
      await proxyApp.close();
    }
  });
});
