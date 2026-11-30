import { randomUUID } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { MerchantAdminEntity } from '@app/database';
import { Argon2PasswordHasher } from '../src/auth/infrastructure/hashing/argon2-password-hasher';
import { AppModule } from './../src/app.module';

const PASSWORD = 'correct-horse-battery-staple';

function shortId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function extractRefreshCookie(setCookieHeader: string[] | undefined): string {
  const cookie = (setCookieHeader ?? []).find((c) =>
    c.startsWith('refresh_token='),
  );
  expect(cookie).toBeDefined();
  const value = cookie!.split(';')[0].split('=')[1];
  return decodeURIComponent(value);
}

describe('Auth (e2e)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let merchantId: string;
  let adminId: string;
  const email = `owner-${randomUUID()}@shop.co.th`;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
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

  it('logs in, sets a refresh cookie, and returns a bearer-ready access token', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD });

    expect(response.status).toBe(201);
    expect(response.body.subject.id).toBe(adminId);
    expect(response.body.subject.merchantStatus).toBe('PENDING');
    expect(response.body.tokenType).toBe('Bearer');
    expect(typeof response.body.accessToken).toBe('string');
    const cookie = response.headers['set-cookie'];
    extractRefreshCookie(cookie as unknown as string[]);
  });

  it('rejects unknown email and wrong password identically, through the unified error envelope', async () => {
    const unknown = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: 'nobody@shop.co.th', password: 'whatever' });
    const wrong = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: 'wrong-password' });

    expect(unknown.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(unknown.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(typeof unknown.body.error.requestId).toBe('string');
    expect(unknown.body.error.requestId.length).toBeGreaterThan(0);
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
});
