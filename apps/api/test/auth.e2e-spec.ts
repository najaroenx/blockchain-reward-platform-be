import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { Test } from '@nestjs/testing';
import { ConsoleLogger, INestApplication, Logger } from '@nestjs/common';
import { DocumentBuilder, OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { MerchantAdminEntity } from '@app/database';
import { PinoLoggerService } from '@app/logging';
import { Argon2PasswordHasher } from '../src/auth/infrastructure/hashing/argon2-password-hasher';
import { AdminSessionAuthorizer } from '../src/auth/infrastructure/admin-session-authorizer';
import {
  InvalidAdminSessionException,
  MerchantRequiredException,
} from '../src/auth/application/exceptions/auth.exceptions';
import {
  CUSTOMER_SESSION_ISSUER,
  CustomerSessionIssuerPort,
} from '../src/auth/auth.module';
import {
  TOKEN_VERIFIER,
  TokenVerifierPort,
} from '../src/auth/application/ports/token-verifier.port';
import { AppModule } from './../src/app.module';
import { createOpenApiDocument } from '../src/openapi';
import { formatThaiDate } from '../src/coupon-types/coupon-type.dto';

const PASSWORD = 'correct-horse-battery-staple';
const fallbackSigningKey = generateKeyPairSync('ec', {
  namedCurve: 'P-256',
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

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
  if (!cookie) {
    throw new Error('Expected refresh_token Set-Cookie header');
  }
  const value = cookie.split(';')[0].split('=')[1];
  return decodeURIComponent(value);
}

async function createAuthApp(
  overrides: NodeJS.ProcessEnv = {},
  logger?: ConsoleLogger,
) {
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    AUTH_SIGNING_PRIVATE_KEY_PEM:
      process.env.AUTH_SIGNING_PRIVATE_KEY_PEM ??
      (process.env.AUTH_VAULT_ADDR ? undefined : fallbackSigningKey.privateKey),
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
    return fixture.createNestApplication(logger ? { logger } : undefined);
  } finally {
    env.restore();
  }
}

/** Records everything the process writes, including Pino's direct fd writes. */
function captureLogs() {
  const chunks: string[] = [];
  const record = (chunk: unknown) => {
    chunks.push(
      chunk instanceof Uint8Array
        ? Buffer.from(chunk).toString('utf8')
        : String(chunk),
    );
  };
  // Pino writes through fs.writeSync, so stdout spies alone would miss it.
  const nodeFs = jest.requireActual<typeof import('node:fs')>('fs');
  const writeSync = nodeFs.writeSync;
  const spies: jest.SpyInstance[] = [
    jest.spyOn(nodeFs, 'writeSync').mockImplementation(((
      fd: number,
      data: string | NodeJS.ArrayBufferView,
      ...rest: unknown[]
    ) => {
      if (fd !== 1 && fd !== 2) {
        return Reflect.apply(writeSync, nodeFs, [fd, data, ...rest]);
      }
      record(data);
      return Buffer.byteLength(data as string);
    }) as typeof nodeFs.writeSync),
  ];
  for (const stream of [process.stdout, process.stderr]) {
    spies.push(
      jest.spyOn(stream, 'write').mockImplementation((chunk) => {
        record(chunk);
        return true;
      }),
    );
  }
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    spies.push(
      jest.spyOn(console, method).mockImplementation((...args) => {
        record(args.map((arg) => inspect(arg, { depth: null })).join(' '));
      }),
    );
  }
  return {
    text: () => chunks.join('\n'),
    restore: () => spies.forEach((spy) => spy.mockRestore()),
  };
}

function expectDocumented(
  document: OpenAPIObject,
  method: 'get' | 'post' | 'delete',
  path: string,
  response: request.Response,
): void {
  const documented = document.paths[path]?.[method]?.responses?.[
    String(response.status)
  ] as
    | {
        description?: string;
        headers?: Record<string, unknown>;
        content?: Record<string, { schema: { $ref: string } }>;
      }
    | undefined;
  const label = `${method} ${path} ${response.status}`;
  expect([label, documented]).toEqual([label, expect.any(Object)]);

  const documentedHeaders = Object.keys(documented?.headers ?? {});
  for (const name of documentedHeaders) {
    expect([label, name, response.headers[name.toLowerCase()]]).toEqual([
      label,
      name,
      expect.anything(),
    ]);
  }
  for (const name of ['Set-Cookie', 'Retry-After']) {
    if (response.headers[name.toLowerCase()] !== undefined) {
      expect([label, documentedHeaders]).toEqual([
        label,
        expect.arrayContaining([name]),
      ]);
    }
  }

  const ref = documented?.content?.['application/json']?.schema.$ref;
  if (response.status === 204) {
    expect(ref).toBeUndefined();
    return;
  }
  const schema = document.components?.schemas?.[ref?.split('/').pop() ?? ''] as
    | { properties: Record<string, unknown> }
    | undefined;
  expect([label, Object.keys(schema?.properties ?? {}).sort()]).toEqual([
    label,
    Object.keys(response.body).sort(),
  ]);
  if (response.status >= 400) {
    expect(documented?.description).toContain(response.body.error.code);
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
  const extraEmails: string[] = [];
  const extraAdminIds: string[] = [];
  const extraMerchantIds: string[] = [];
  const extraScopes: string[] = [];
  const extraCustomerIds: string[] = [];
  const extraChallengeIds: string[] = [];
  const extraPlatformAdminIds: string[] = [];

  beforeAll(async () => {
    app = await createAuthApp();
    // One IPv4 listener: supertest would otherwise bind a new port per request.
    await app.listen(0, '127.0.0.1');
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
    const allAdminIds = [adminId, ...extraAdminIds];
    const allMerchantIds = [merchantId, ...extraMerchantIds];
    const identifiers = [
      email,
      unknownEmail,
      lockedEmail,
      limitedEmail,
      ...extraEmails,
    ].map(identifierHash);
    if (extraScopes.length > 0) {
      await dataSource.query(
        'DELETE FROM idempotency_key WHERE scope = ANY($1::text[])',
        [extraScopes],
      );
      await dataSource.query(
        'DELETE FROM operation WHERE actor_scope = ANY($1::text[])',
        [extraScopes],
      );
    }
    if (extraMerchantIds.length > 0) {
      await dataSource.query(
        "DELETE FROM wallet WHERE owner_kind = 'MERCHANT' AND owner_id = ANY($1::text[])",
        [extraMerchantIds],
      );
    }
    await dataSource.query(
      'DELETE FROM login_lockout WHERE identifier_hash = ANY($1)',
      [identifiers],
    );
    await dataSource.query(
      'DELETE FROM login_attempt WHERE identifier_hash = ANY($1)',
      [identifiers],
    );
    if (extraCustomerIds.length > 0) {
      await dataSource.query(
        'DELETE FROM auth_event WHERE subject_id = ANY($1::text[])',
        [extraCustomerIds],
      );
      await dataSource.query(
        'DELETE FROM auth_session WHERE customer_id = ANY($1::text[]) AND parent_id IS NOT NULL',
        [extraCustomerIds],
      );
      await dataSource.query(
        'DELETE FROM auth_session WHERE customer_id = ANY($1::text[])',
        [extraCustomerIds],
      );
      await dataSource.query(
        'DELETE FROM customer WHERE id = ANY($1::text[])',
        [extraCustomerIds],
      );
    }
    if (extraChallengeIds.length > 0) {
      await dataSource.query(
        'DELETE FROM otp_challenge WHERE id = ANY($1::text[])',
        [extraChallengeIds],
      );
    }
    if (extraPlatformAdminIds.length > 0) {
      await dataSource.query(
        'DELETE FROM auth_event WHERE subject_id = ANY($1::text[])',
        [extraPlatformAdminIds],
      );
      await dataSource.query(
        'DELETE FROM auth_session WHERE platform_admin_id = ANY($1::text[])',
        [extraPlatformAdminIds],
      );
      await dataSource.query(
        'DELETE FROM platform_admin WHERE id = ANY($1::text[])',
        [extraPlatformAdminIds],
      );
    }
    await dataSource.query(
      'DELETE FROM auth_event WHERE subject_id = ANY($1::text[])',
      [allAdminIds],
    );
    await dataSource.query(
      'DELETE FROM auth_session WHERE merchant_admin_id = ANY($1::text[]) AND parent_id IS NOT NULL',
      [allAdminIds],
    );
    await dataSource.query(
      'DELETE FROM auth_session WHERE merchant_admin_id = ANY($1::text[])',
      [allAdminIds],
    );
    await dataSource.query(
      'DELETE FROM merchant_admin WHERE id = ANY($1::text[])',
      [allAdminIds],
    );
    await dataSource.query('DELETE FROM merchant WHERE id = ANY($1::text[])', [
      allMerchantIds,
    ]);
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
    expect(refreshed.status).toBe(200);
    expect(refreshed.headers['cache-control']).toBe('no-store');
    expect(refreshed.headers['pragma']).toBe('no-cache');
    expect(refreshed.headers['set-cookie']).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Max-Age=2592000'),
        expect.stringContaining('HttpOnly'),
        expect.stringContaining('Secure'),
        expect.stringContaining('SameSite=Strict'),
        expect.stringContaining('Path=/api/v1/auth'),
      ]),
    );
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
    const clearedOnDelete = (
      revokeAll.headers['set-cookie'] as unknown as string[]
    )?.find((c) => c.startsWith('refresh_token='));
    expect(clearedOnDelete).toBeDefined();
    expect(clearedOnDelete).toContain('Path=/api/v1/auth');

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
    await dataSource.query(
      'DELETE FROM login_attempt WHERE identifier_hash = ANY($1)',
      [[unknownEmail, lockedEmail].map(identifierHash)],
    );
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
      await proxyApp.listen(0, '127.0.0.1');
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

  it('documents register endpoint schemas and status codes in OpenAPI', () => {
    const document = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().build(),
    );
    const registerOp = document.paths['/api/v1/auth/register']?.post;
    expect(registerOp).toBeDefined();
    expect(registerOp?.responses?.['201']).toBeDefined();
    expect(registerOp?.responses?.['400']).toBeDefined();
    expect(registerOp?.responses?.['409']).toBeDefined();
    expect(registerOp?.responses?.['429']).toMatchObject({
      headers: { 'Retry-After': { schema: { type: 'integer' } } },
    });
    expect(document.components?.schemas?.RegisterRequestDto).toMatchObject({
      properties: {
        email: { type: 'string' },
        password: { type: 'string', writeOnly: true },
        displayName: { type: 'string' },
      },
    });
    expect(document.components?.schemas?.RegisterResponseDto).toBeDefined();
  });

  it('validates register input, prevents duplicate normalized email, enforces per-IP rate limits, and completes register -> login -> 403 MERCHANT_REQUIRED -> shop bind -> refresh flow', async () => {
    const featureApp = await createAuthApp({
      POINT_TYPE_ADMISSION_ENABLED: 'true',
      LOGIN_IP_LIMIT: '200',
      MERCHANT_SIGNUP_IP_LIMIT: '100',
      TRUSTED_PROXY_ADDRESSES: '127.0.0.1',
    });
    await featureApp.listen(0, '127.0.0.1');
    try {
      for (const invalidBody of [
        { email: 'not-an-email', password: PASSWORD, displayName: 'Owner' },
        { email: 'ok@shop.co.th', password: 'short', displayName: 'Owner' },
        { email: 'ok@shop.co.th', password: PASSWORD, displayName: '   ' },
        {
          email: 'ok@shop.co.th',
          password: PASSWORD,
          displayName: 'Owner',
          role: 'PLATFORM_ADMIN',
        },
      ]) {
        const bad = await request(featureApp.getHttpServer())
          .post('/api/v1/auth/register')
          .set('X-Forwarded-For', '198.51.100.10')
          .send(invalidBody)
          .expect(400);
        expect(bad.body.error.code).toBe('VALIDATION_FAILED');
      }

      const rawEmail = `  Reg-${randomUUID()}@Shop.CO.TH  `;
      const normalized = rawEmail.trim().toLowerCase();
      extraEmails.push(normalized);

      const registered = await request(featureApp.getHttpServer())
        .post('/api/v1/auth/register')
        .set('X-Forwarded-For', '198.51.100.11')
        .send({
          email: rawEmail,
          password: PASSWORD,
          displayName: '  เจ้าของร้านใหม่  ',
        })
        .expect(201);

      expect(registered.headers['cache-control']).toBe('no-store');
      expect(registered.headers['set-cookie']).toBeUndefined();
      expect(registered.body).toEqual({
        adminId: expect.stringMatching(/^adm_/),
        email: rawEmail.trim(),
        displayName: 'เจ้าของร้านใหม่',
        merchantId: null,
        createdAt: expect.any(String),
      });
      extraAdminIds.push(registered.body.adminId);

      const [eventRow] = await dataSource.query(
        `SELECT kind, subject_kind FROM auth_event WHERE subject_id = $1 AND kind = 'REGISTER'`,
        [registered.body.adminId],
      );
      expect(eventRow).toEqual({
        kind: 'REGISTER',
        subject_kind: 'MERCHANT_ADMIN',
      });

      const duplicate = await request(featureApp.getHttpServer())
        .post('/api/v1/auth/register')
        .set('X-Forwarded-For', '198.51.100.11')
        .send({
          email: normalized,
          password: PASSWORD,
          displayName: 'อีกคน',
        })
        .expect(409);
      expect(duplicate.body.error.code).toBe('EMAIL_TAKEN');

      const login = await request(featureApp.getHttpServer())
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', '198.51.100.11')
        .send({ email: normalized, password: PASSWORD })
        .expect(200);
      expect(login.body.subject).toEqual({
        kind: 'MERCHANT_ADMIN',
        id: registered.body.adminId,
        merchantId: null,
        merchantStatus: null,
      });
      const preShopBearer = `Bearer ${login.body.accessToken}`;
      const firstRefreshToken = extractRefreshCookie(
        login.headers['set-cookie'] as unknown as string[],
      );

      const couponBlocked = await request(featureApp.getHttpServer())
        .post('/v1/coupon-types')
        .set('Authorization', preShopBearer)
        .set('Idempotency-Key', randomUUID())
        .send({
          name: 'Blocked coupon',
          faceValue: '100',
          totalSupply: 1,
          startsAt: formatThaiDate(new Date(Date.now() + 60_000)),
          expiresAt: formatThaiDate(new Date(Date.now() + 120_000)),
        })
        .expect(403);
      expect(couponBlocked.body.error.code).toBe('MERCHANT_REQUIRED');

      const pointBlocked = await request(featureApp.getHttpServer())
        .post('/api/v1/point-types')
        .set('Authorization', preShopBearer)
        .set('Idempotency-Key', randomUUID())
        .send({ name: 'Blocked Points', symbol: 'BLK', decimals: 18 })
        .expect(403);
      expect(pointBlocked.body.error.code).toBe('MERCHANT_REQUIRED');

      const listingBlocked = await request(featureApp.getHttpServer())
        .post('/api/v1/listings')
        .set('Authorization', preShopBearer)
        .set('Idempotency-Key', randomUUID())
        .send({
          couponTypeId: 'ct_missing',
          unitPrice: '1000000000000000000',
          quantity: 1,
        })
        .expect(403);
      expect(listingBlocked.body.error.code).toBe('MERCHANT_REQUIRED');

      const authorizer = featureApp.get(AdminSessionAuthorizer);
      const verifier = featureApp.get<TokenVerifierPort>(TOKEN_VERIFIER);
      const verifiedPre = await verifier.verify(login.body.accessToken);
      await expect(
        authorizer.merchantScope(dataSource.manager, verifiedPre),
      ).rejects.toBeInstanceOf(MerchantRequiredException);
      await expect(
        authorizer.merchantScope(dataSource.manager, {
          ...verifiedPre,
          sessionId: 'ses_missing',
        }),
      ).rejects.toBeInstanceOf(InvalidAdminSessionException);

      const bindKey = randomUUID();
      const scope = `merchant_admin:${registered.body.adminId}`;
      extraScopes.push(scope);

      const bound = await request(featureApp.getHttpServer())
        .post('/api/v1/merchants')
        .set('Authorization', preShopBearer)
        .set('Idempotency-Key', bindKey)
        .send({ name: 'ร้านใหม่หลังสมัคร' })
        .expect(201);
      expect(bound.body).toMatchObject({
        name: 'ร้านใหม่หลังสมัคร',
        status: 'PENDING',
        admin: {
          adminId: registered.body.adminId,
        },
        wallet: {
          address: expect.stringMatching(/^0x[0-9a-f]{40}$/),
          ready: false,
        },
        provisioning: { status: 'PENDING' },
      });
      expect(bound.body.admin).toEqual({ adminId: registered.body.adminId });
      extraMerchantIds.push(bound.body.merchantId);
      extraScopes.push(`merchant:${bound.body.merchantId}`);

      const replayBound = await request(featureApp.getHttpServer())
        .post('/api/v1/merchants')
        .set('Authorization', preShopBearer)
        .set('Idempotency-Key', bindKey)
        .send({ name: 'ร้านใหม่หลังสมัคร' })
        .expect(201);
      expect(replayBound.body).toEqual(bound.body);

      const secondShop = await request(featureApp.getHttpServer())
        .post('/api/v1/merchants')
        .set('Authorization', preShopBearer)
        .set('Idempotency-Key', randomUUID())
        .send({ name: 'ร้านที่สอง' })
        .expect(409);
      expect(secondShop.body.error.code).toBe('ADMIN_ALREADY_HAS_MERCHANT');

      const refreshed = await request(featureApp.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Cookie', `refresh_token=${firstRefreshToken}`);
      expect(refreshed.status).toBe(200);
      expect(refreshed.headers['set-cookie']).toEqual(
        expect.arrayContaining([expect.stringContaining('Max-Age=2592000')]),
      );
      const postShopBearer = `Bearer ${refreshed.body.accessToken}`;

      const couponAllowed = await request(featureApp.getHttpServer())
        .get('/v1/coupon-types')
        .set('Authorization', postShopBearer)
        .expect(200);
      expect(couponAllowed.body).toEqual({ couponTypes: [] });

      const verifiedPost = await verifier.verify(refreshed.body.accessToken);
      await expect(
        authorizer.merchantScope(dataSource.manager, verifiedPost),
      ).resolves.toEqual({
        allMerchants: false,
        merchantId: bound.body.merchantId,
      });
      await expect(
        authorizer.merchantScope(dataSource.manager, {
          ...verifiedPost,
          subject: { ...verifiedPost.subject, merchantId: 'mch_wrong' },
        }),
      ).rejects.toBeInstanceOf(InvalidAdminSessionException);
    } finally {
      await featureApp.close();
    }

    const rateApp = await createAuthApp({
      MERCHANT_SIGNUP_IP_LIMIT: '2',
      TRUSTED_PROXY_ADDRESSES: '127.0.0.1',
    });
    await rateApp.listen(0, '127.0.0.1');
    try {
      for (let i = 0; i < 2; i += 1) {
        const regEmail = `rate-${randomUUID()}@shop.co.th`;
        extraEmails.push(regEmail);
        const ok = await request(rateApp.getHttpServer())
          .post('/api/v1/auth/register')
          .set('X-Forwarded-For', '198.51.100.50')
          .send({
            email: regEmail,
            password: PASSWORD,
            displayName: 'Rate Test',
          })
          .expect(201);
        extraAdminIds.push(ok.body.adminId);
      }
      const blocked = await request(rateApp.getHttpServer())
        .post('/api/v1/auth/register')
        .set('X-Forwarded-For', '198.51.100.50')
        .send({
          email: `rate-${randomUUID()}@shop.co.th`,
          password: PASSWORD,
          displayName: 'Rate Blocked',
        })
        .expect(429);
      expect(blocked.body.error.code).toBe('RATE_LIMITED');
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);

      const otherIpEmail = `rate-${randomUUID()}@shop.co.th`;
      extraEmails.push(otherIpEmail);
      const otherIp = await request(rateApp.getHttpServer())
        .post('/api/v1/auth/register')
        .set('X-Forwarded-For', '198.51.100.51')
        .send({
          email: otherIpEmail,
          password: PASSWORD,
          displayName: 'Other IP',
        })
        .expect(201);
      extraAdminIds.push(otherIp.body.adminId);
    } finally {
      await rateApp.close();
    }
  }, 30_000);

  it('BE-0307b: 15 concurrent failed logins yield 5 401s and 10 423s, lockout expires after 15 minutes, and valid login resets the failure counter', async () => {
    const lockoutApp = await createAuthApp({
      LOGIN_IP_LIMIT: '200',
      TRUSTED_PROXY_ADDRESSES: '127.0.0.1',
    });
    await lockoutApp.listen(0, '127.0.0.1');
    try {
      const burstEmail = `burst-${randomUUID()}@shop.co.th`;
      extraEmails.push(burstEmail);
      const reg = await request(lockoutApp.getHttpServer())
        .post('/api/v1/auth/register')
        .set('X-Forwarded-For', '203.0.113.10')
        .send({
          email: burstEmail,
          password: PASSWORD,
          displayName: 'Lockout Target',
        })
        .expect(201);
      extraAdminIds.push(reg.body.adminId);

      const burstResponses = await Promise.all(
        Array.from({ length: 15 }, (_, idx) =>
          request(lockoutApp.getHttpServer())
            .post('/api/v1/auth/login')
            .set('X-Forwarded-For', `203.0.113.${20 + idx}`)
            .send({ email: burstEmail, password: 'wrong-password-123' }),
        ),
      );

      const count401 = burstResponses.filter((r) => r.status === 401).length;
      const count423 = burstResponses.filter((r) => r.status === 423).length;
      expect(count401).toBe(5);
      expect(count423).toBe(10);
      for (const r of burstResponses.filter((res) => res.status === 423)) {
        expect(r.body.error.code).toBe('ACCOUNT_LOCKED');
        expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
      }

      await request(lockoutApp.getHttpServer())
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', '203.0.113.99')
        .send({ email: burstEmail, password: PASSWORD })
        .expect(423);

      const burstHash = identifierHash(burstEmail);
      await dataSource.query(
        `UPDATE login_lockout
            SET locked_until = now() - interval '1 second'
          WHERE identifier_hash = $1`,
        [burstHash],
      );
      await dataSource.query(
        `UPDATE login_attempt
            SET created_at = created_at - interval '15 minutes 1 second'
          WHERE identifier_hash = $1`,
        [burstHash],
      );

      const unlocked = await request(lockoutApp.getHttpServer())
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', '203.0.113.99')
        .send({ email: burstEmail, password: PASSWORD })
        .expect(200);
      expect(unlocked.body.subject.id).toBe(reg.body.adminId);

      const [remainingLock] = await dataSource.query(
        'SELECT identifier_hash FROM login_lockout WHERE identifier_hash = $1',
        [burstHash],
      );
      expect(remainingLock).toBeUndefined();

      for (let i = 0; i < 4; i += 1) {
        await request(lockoutApp.getHttpServer())
          .post('/api/v1/auth/login')
          .set('X-Forwarded-For', '203.0.113.99')
          .send({ email: burstEmail, password: 'wrong-password-123' })
          .expect(401);
      }
      await request(lockoutApp.getHttpServer())
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', '203.0.113.99')
        .send({ email: burstEmail, password: PASSWORD })
        .expect(200);
      for (let i = 0; i < 4; i += 1) {
        await request(lockoutApp.getHttpServer())
          .post('/api/v1/auth/login')
          .set('X-Forwarded-For', '203.0.113.99')
          .send({ email: burstEmail, password: 'wrong-password-123' })
          .expect(401);
      }
    } finally {
      await lockoutApp.close();
    }
  }, 30_000);

  it('BE-0307c: handles 20 concurrent refreshes of the same token with 1 200, 19 401 SESSION_COMPROMISED, 0 500s, and 0 live family rows', async () => {
    const burstApp = await createAuthApp({
      LOGIN_IP_LIMIT: '200',
      TRUSTED_PROXY_ADDRESSES: '127.0.0.1',
    });
    await burstApp.listen(0, '127.0.0.1');
    try {
      const verifier = burstApp.get<TokenVerifierPort>(TOKEN_VERIFIER);
      const login = await request(burstApp.getHttpServer())
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', '198.51.100.80')
        .send({ email, password: PASSWORD })
        .expect(200);
      const sharedRefresh = extractRefreshCookie(
        login.headers['set-cookie'] as unknown as string[],
      );
      const verifiedLogin = await verifier.verify(login.body.accessToken);
      const [{ family_id: familyId }] = await dataSource.query<
        Array<{ family_id: string }>
      >('SELECT family_id FROM auth_session WHERE id = $1', [
        verifiedLogin.sessionId,
      ]);

      const responses = await Promise.all(
        Array.from({ length: 20 }, (_, idx) =>
          request(burstApp.getHttpServer())
            .post('/api/v1/auth/refresh')
            .set('X-Forwarded-For', `198.51.100.${100 + idx}`)
            .set('Cookie', `refresh_token=${sharedRefresh}`),
        ),
      );

      expect(responses.filter((r) => r.status === 500)).toHaveLength(0);
      const succeeded = responses.filter((r) => r.status === 200);
      const compromised = responses.filter((r) => r.status === 401);
      expect(succeeded).toHaveLength(1);
      expect(compromised).toHaveLength(19);
      expect(succeeded[0].headers['set-cookie']).toEqual(
        expect.arrayContaining([expect.stringContaining('Max-Age=2592000')]),
      );
      for (const res of compromised) {
        expect(res.body.error.code).toBe('SESSION_COMPROMISED');
      }

      const [{ live }] = await dataSource.query<Array<{ live: number }>>(
        'SELECT count(*)::int AS live FROM auth_session WHERE family_id = $1 AND revoked_at IS NULL',
        [familyId],
      );
      expect(live).toBe(0);

      const reuseEvents = await dataSource.query<
        Array<{ session_id: string; family_id: string }>
      >(
        `SELECT session_id, metadata->>'familyId' AS family_id
           FROM auth_event
          WHERE kind = 'REUSE_DETECTED' AND session_id = $1`,
        [verifiedLogin.sessionId],
      );
      expect(reuseEvents.length).toBeGreaterThanOrEqual(1);
      expect(reuseEvents[0].family_id).toBe(familyId);
    } finally {
      await burstApp.close();
    }
  }, 30_000);

  it('BE-0307c & BE-0308: isolates multi-device families on reuse and logout, keeps logout idempotent, and audits LOGOUT with session_id on single and all-session revocation', async () => {
    const sessionApp = await createAuthApp({
      LOGIN_IP_LIMIT: '200',
      TRUSTED_PROXY_ADDRESSES: '127.0.0.1',
    });
    await sessionApp.listen(0, '127.0.0.1');
    try {
      const verifier = sessionApp.get<TokenVerifierPort>(TOKEN_VERIFIER);
      const isoEmail = `iso-${randomUUID()}@shop.co.th`;
      extraEmails.push(isoEmail);
      const reg = await request(sessionApp.getHttpServer())
        .post('/api/v1/auth/register')
        .set('X-Forwarded-For', '198.51.100.140')
        .send({
          email: isoEmail,
          password: PASSWORD,
          displayName: 'Multi Device Owner',
        })
        .expect(201);
      const targetAdminId: string = reg.body.adminId;
      extraAdminIds.push(targetAdminId);

      // Family isolation: compromising phone (fam_1) leaves laptop (fam_2) alive.
      const phone1 = await request(sessionApp.getHttpServer())
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', '198.51.100.141')
        .send({ email: isoEmail, password: PASSWORD })
        .expect(200);
      const laptop1 = await request(sessionApp.getHttpServer())
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', '198.51.100.142')
        .send({ email: isoEmail, password: PASSWORD })
        .expect(200);
      const phone1Refresh = extractRefreshCookie(
        phone1.headers['set-cookie'] as unknown as string[],
      );
      const laptop1Refresh = extractRefreshCookie(
        laptop1.headers['set-cookie'] as unknown as string[],
      );

      const phone1Rotated = await request(sessionApp.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Cookie', `refresh_token=${phone1Refresh}`)
        .expect(200);
      const phone1ChildRefresh = extractRefreshCookie(
        phone1Rotated.headers['set-cookie'] as unknown as string[],
      );

      const phone1Reuse = await request(sessionApp.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Cookie', `refresh_token=${phone1Refresh}`)
        .expect(401);
      expect(phone1Reuse.body.error.code).toBe('SESSION_COMPROMISED');

      const phone1ChildAfter = await request(sessionApp.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Cookie', `refresh_token=${phone1ChildRefresh}`)
        .expect(401);
      expect(phone1ChildAfter.body.error.code).toBe('REFRESH_TOKEN_REVOKED');

      const laptop1StillAlive = await request(sessionApp.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Cookie', `refresh_token=${laptop1Refresh}`)
        .expect(200);
      const laptop1NextRefresh = extractRefreshCookie(
        laptop1StillAlive.headers['set-cookie'] as unknown as string[],
      );

      // Single-device logout: idempotent 204, audits session_id, does not revoke other device.
      const phone2 = await request(sessionApp.getHttpServer())
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', '198.51.100.143')
        .send({ email: isoEmail, password: PASSWORD })
        .expect(200);
      const phone2Verified = await verifier.verify(phone2.body.accessToken);
      const phone2Bearer = `Bearer ${phone2.body.accessToken}`;

      // Unbound admin (merchant_id IS NULL) can list their live sessions.
      const listedBefore = await request(sessionApp.getHttpServer())
        .get('/api/v1/auth/sessions')
        .set('Authorization', phone2Bearer)
        .expect(200);
      expect(listedBefore.body.sessions).toHaveLength(2);

      await request(sessionApp.getHttpServer())
        .post('/api/v1/auth/logout')
        .set('X-Forwarded-For', '198.51.100.143')
        .set('Authorization', phone2Bearer)
        .expect(204);
      // Second logout with the same bearer token remains 204 No Content.
      await request(sessionApp.getHttpServer())
        .post('/api/v1/auth/logout')
        .set('X-Forwarded-For', '198.51.100.143')
        .set('Authorization', phone2Bearer)
        .expect(204);

      const singleLogoutEvents = await dataSource.query<
        Array<{ kind: string; session_id: string }>
      >(
        `SELECT kind, session_id
           FROM auth_event
          WHERE subject_id = $1 AND kind = 'LOGOUT' AND session_id = $2`,
        [targetAdminId, phone2Verified.sessionId],
      );
      expect(singleLogoutEvents).toEqual([
        { kind: 'LOGOUT', session_id: phone2Verified.sessionId },
      ]);

      const sessionsAfterSingleLogout = await request(
        sessionApp.getHttpServer(),
      )
        .get('/api/v1/auth/sessions')
        .set('Authorization', phone2Bearer)
        .expect(401);
      expect(sessionsAfterSingleLogout.body.error.code).toBe('UNAUTHENTICATED');

      const laptopStillRefreshes = await request(sessionApp.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Cookie', `refresh_token=${laptop1NextRefresh}`)
        .expect(200);
      const laptopActiveRefresh = extractRefreshCookie(
        laptopStillRefreshes.headers['set-cookie'] as unknown as string[],
      );

      // Logout-all (DELETE /api/v1/auth/sessions): clears cookie, marks LOGOUT, audits caller sessionId, blocks old JWT on /sessions.
      const phone3 = await request(sessionApp.getHttpServer())
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', '198.51.100.144')
        .send({ email: isoEmail, password: PASSWORD })
        .expect(200);
      const phone3Verified = await verifier.verify(phone3.body.accessToken);
      const phone3Refresh = extractRefreshCookie(
        phone3.headers['set-cookie'] as unknown as string[],
      );
      const phone3Bearer = `Bearer ${phone3.body.accessToken}`;

      const deleteAll = await request(sessionApp.getHttpServer())
        .delete('/api/v1/auth/sessions')
        .set('X-Forwarded-For', '198.51.100.144')
        .set('Authorization', phone3Bearer)
        .expect(204);
      const clearedCookie = (
        deleteAll.headers['set-cookie'] as unknown as string[]
      )?.find((c) => c.startsWith('refresh_token='));
      expect(clearedCookie).toBeDefined();
      expect(clearedCookie).toContain('Path=/api/v1/auth');

      const [phone3Row] = await dataSource.query<
        Array<{ revoked_reason: string | null }>
      >('SELECT revoked_reason FROM auth_session WHERE id = $1', [
        phone3Verified.sessionId,
      ]);
      const laptopVerified = await verifier.verify(
        laptopStillRefreshes.body.accessToken,
      );
      const [laptopRow] = await dataSource.query<
        Array<{ revoked_reason: string | null }>
      >('SELECT revoked_reason FROM auth_session WHERE id = $1', [
        laptopVerified.sessionId,
      ]);
      expect(phone3Row.revoked_reason).toBe('LOGOUT');
      expect(laptopRow.revoked_reason).toBe('LOGOUT');

      const revokeAllEvents = await dataSource.query<
        Array<{ kind: string; session_id: string }>
      >(
        `SELECT kind, session_id
           FROM auth_event
          WHERE subject_id = $1 AND kind = 'LOGOUT' AND session_id = $2`,
        [targetAdminId, phone3Verified.sessionId],
      );
      expect(revokeAllEvents).toEqual([
        { kind: 'LOGOUT', session_id: phone3Verified.sessionId },
      ]);

      const getAfterRevokeAll = await request(sessionApp.getHttpServer())
        .get('/api/v1/auth/sessions')
        .set('Authorization', phone3Bearer)
        .expect(401);
      expect(getAfterRevokeAll.body.error.code).toBe('UNAUTHENTICATED');

      const deleteAfterRevokeAll = await request(sessionApp.getHttpServer())
        .delete('/api/v1/auth/sessions')
        .set('Authorization', phone3Bearer)
        .expect(401);
      expect(deleteAfterRevokeAll.body.error.code).toBe('UNAUTHENTICATED');

      await request(sessionApp.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Cookie', `refresh_token=${phone3Refresh}`)
        .expect(401);
      await request(sessionApp.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Cookie', `refresh_token=${laptopActiveRefresh}`)
        .expect(401);
    } finally {
      await sessionApp.close();
    }
  }, 30_000);

  it('BE-0307a: rejects expired refresh tokens with REFRESH_TOKEN_EXPIRED and rejects /sessions and /refresh when account is disabled', async () => {
    const guardApp = await createAuthApp({
      LOGIN_IP_LIMIT: '200',
      TRUSTED_PROXY_ADDRESSES: '127.0.0.1',
    });
    await guardApp.listen(0, '127.0.0.1');
    try {
      const verifier = guardApp.get<TokenVerifierPort>(TOKEN_VERIFIER);
      const targetEmail = `guard-${randomUUID()}@shop.co.th`;
      extraEmails.push(targetEmail);
      const reg = await request(guardApp.getHttpServer())
        .post('/api/v1/auth/register')
        .set('X-Forwarded-For', '198.51.100.160')
        .send({
          email: targetEmail,
          password: PASSWORD,
          displayName: 'Guard Target',
        })
        .expect(201);
      const targetAdminId: string = reg.body.adminId;
      extraAdminIds.push(targetAdminId);

      // Expired session refresh -> 401 REFRESH_TOKEN_EXPIRED
      const expiredLogin = await request(guardApp.getHttpServer())
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', '198.51.100.161')
        .send({ email: targetEmail, password: PASSWORD })
        .expect(200);
      const expiredRefresh = extractRefreshCookie(
        expiredLogin.headers['set-cookie'] as unknown as string[],
      );
      const expiredVerified = await verifier.verify(
        expiredLogin.body.accessToken,
      );
      await dataSource.query(
        `UPDATE auth_session
            SET created_at = now() - interval '31 days',
                expires_at = now() - interval '1 day'
          WHERE id = $1`,
        [expiredVerified.sessionId],
      );

      const expiredRes = await request(guardApp.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Cookie', `refresh_token=${expiredRefresh}`)
        .expect(401);
      expect(expiredRes.body.error.code).toBe('REFRESH_TOKEN_EXPIRED');

      const expiredListRes = await request(guardApp.getHttpServer())
        .get('/api/v1/auth/sessions')
        .set('Authorization', `Bearer ${expiredLogin.body.accessToken}`)
        .expect(401);
      expect(expiredListRes.body.error.code).toBe('UNAUTHENTICATED');

      // Disabled account -> 401 UNAUTHENTICATED on /sessions and 401 REFRESH_TOKEN_REVOKED on /refresh
      const activeLogin = await request(guardApp.getHttpServer())
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', '198.51.100.162')
        .send({ email: targetEmail, password: PASSWORD })
        .expect(200);
      const activeRefresh = extractRefreshCookie(
        activeLogin.headers['set-cookie'] as unknown as string[],
      );
      const activeBearer = `Bearer ${activeLogin.body.accessToken}`;

      await dataSource.query(
        'UPDATE merchant_admin SET disabled_at = now() WHERE id = $1',
        [targetAdminId],
      );

      const disabledSessions = await request(guardApp.getHttpServer())
        .get('/api/v1/auth/sessions')
        .set('Authorization', activeBearer)
        .expect(401);
      expect(disabledSessions.body.error.code).toBe('UNAUTHENTICATED');

      const disabledDeleteSessions = await request(guardApp.getHttpServer())
        .delete('/api/v1/auth/sessions')
        .set('Authorization', activeBearer)
        .expect(401);
      expect(disabledDeleteSessions.body.error.code).toBe('UNAUTHENTICATED');

      const disabledRefresh = await request(guardApp.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Cookie', `refresh_token=${activeRefresh}`)
        .expect(401);
      expect(disabledRefresh.body.error.code).toBe('REFRESH_TOKEN_REVOKED');
    } finally {
      await guardApp.close();
    }
  }, 30_000);

  it('BE-0392: issues CUSTOMER sessions via CUSTOMER_SESSION_ISSUER, enforces per-customer isolation, rotates and detects reuse, rejects CUSTOMER on deposits (403), revokes SUSPENDED/disabled customers, and rejects PLATFORM_ADMIN refresh with 401 REFRESH_TOKEN_INVALID', async () => {
    const customerApp = await createAuthApp({
      LOGIN_IP_LIMIT: '200',
      TRUSTED_PROXY_ADDRESSES: '127.0.0.1',
    });
    await customerApp.listen(0, '127.0.0.1');
    try {
      const issuer = customerApp.get<CustomerSessionIssuerPort>(
        CUSTOMER_SESSION_ISSUER,
      );

      const createCustomerFixture = async () => {
        const challengeId = shortId('ch');
        const customerId = shortId('cus');
        const digits = (
          (BigInt('0x' + randomUUID().replace(/-/g, '').slice(0, 12)) %
            900_000_000n) +
          100_000_000n
        ).toString();
        const phone = `+66${digits}`;
        const now = new Date();
        const expiresAt = new Date(now.getTime() + 5 * 60_000);
        const codeHash = identifierHash(`${challengeId}:123456`);
        const telHash = createHash('sha256').update(phone).digest();

        await dataSource.query(
          `INSERT INTO otp_challenge
             (id, phone_e164, code_hash, pepper_ref, status, attempts, created_at, expires_at, verified_at)
           VALUES ($1, $2, $3, 'kms://otp-pepper/v1', 'VERIFIED', 1, $4, $5, $4)`,
          [challengeId, phone, codeHash, now, expiresAt],
        );
        extraChallengeIds.push(challengeId);

        await dataSource.query(
          `INSERT INTO customer
             (id, phone_e164, status, phone_verified_at, verified_challenge_id, tel_hash)
           VALUES ($1, $2, 'ACTIVE', $3, $4, $5)`,
          [customerId, phone, now, challengeId, telHash],
        );
        extraCustomerIds.push(customerId);
        return customerId;
      };

      const customerA = await createCustomerFixture();
      const customerB = await createCustomerFixture();
      const customerIp = createHash('sha256').update('198.51.100.200').digest();

      const phoneA = await issuer.issueCustomerSession({
        customerId: customerA,
        ipHash: customerIp,
      });
      const laptopA = await issuer.issueCustomerSession({
        customerId: customerA,
        ipHash: customerIp,
      });
      const deviceB = await issuer.issueCustomerSession({
        customerId: customerB,
        ipHash: customerIp,
      });

      // Customer A GET /api/v1/auth/sessions returns only Customer A's 2 sessions with safe fields only.
      const listA = await request(customerApp.getHttpServer())
        .get('/api/v1/auth/sessions')
        .set('Authorization', `Bearer ${phoneA.accessToken}`)
        .expect(200);
      expect(listA.body.sessions).toHaveLength(2);
      expect(
        listA.body.sessions
          .map((s: { sessionId: string }) => s.sessionId)
          .sort(),
      ).toEqual([phoneA.sessionId, laptopA.sessionId].sort());
      for (const summary of listA.body.sessions as Array<
        Record<string, unknown>
      >) {
        expect(Object.keys(summary).sort()).toEqual([
          'createdAt',
          'current',
          'expiresAt',
          'sessionId',
        ]);
        expect(summary.sessionId).not.toBe(deviceB.sessionId);
      }

      // Customer A POST /api/v1/auth/refresh returns 200, new CUSTOMER JWT without merchantId, and rotated cookie.
      const refreshA = await request(customerApp.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Cookie', `refresh_token=${phoneA.refreshToken}`)
        .expect(200);
      const rotatedPhoneARefresh = extractRefreshCookie(
        refreshA.headers['set-cookie'] as unknown as string[],
      );
      expect(rotatedPhoneARefresh).not.toBe(phoneA.refreshToken);
      const decodedPayload = JSON.parse(
        Buffer.from(
          (refreshA.body.accessToken as string).split('.')[1],
          'base64url',
        ).toString('utf8'),
      ) as Record<string, unknown>;
      expect(decodedPayload.kind).toBe('CUSTOMER');
      expect(decodedPayload.sub).toBe(customerA);
      expect('merchantId' in decodedPayload).toBe(false);

      // Reusing Customer A's old refresh token returns 401 SESSION_COMPROMISED and revokes that family while laptopA stays live.
      const reuseA = await request(customerApp.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Cookie', `refresh_token=${phoneA.refreshToken}`)
        .expect(401);
      expect(reuseA.body.error.code).toBe('SESSION_COMPROMISED');

      const childRevoked = await request(customerApp.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Cookie', `refresh_token=${rotatedPhoneARefresh}`)
        .expect(401);
      expect(childRevoked.body.error.code).toBe('REFRESH_TOKEN_REVOKED');

      const laptopRefreshed = await request(customerApp.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Cookie', `refresh_token=${laptopA.refreshToken}`)
        .expect(200);
      const laptopActiveBearer = `Bearer ${laptopRefreshed.body.accessToken}`;
      const laptopActiveRefresh = extractRefreshCookie(
        laptopRefreshed.headers['set-cookie'] as unknown as string[],
      );

      // Customer A calling POST /api/v1/deposits returns 403 FORBIDDEN.
      const forbiddenDeposit = await request(customerApp.getHttpServer())
        .post('/api/v1/deposits')
        .set('Authorization', laptopActiveBearer)
        .set('Idempotency-Key', randomUUID())
        .send({ merchantId, amount: '100.00' })
        .expect(403);
      expect(forbiddenDeposit.body.error.code).toBe('FORBIDDEN');

      // Customer A DELETE /api/v1/auth/sessions returns 204, clears cookie, revokes Customer A while Customer B still refreshes 200.
      const deleteA = await request(customerApp.getHttpServer())
        .delete('/api/v1/auth/sessions')
        .set('Authorization', laptopActiveBearer)
        .expect(204);
      const clearedCookie = (
        deleteA.headers['set-cookie'] as unknown as string[]
      )?.find((c) => c.startsWith('refresh_token='));
      expect(clearedCookie).toBeDefined();
      expect(clearedCookie).toContain('Path=/api/v1/auth');

      await request(customerApp.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Cookie', `refresh_token=${laptopActiveRefresh}`)
        .expect(401);

      const refreshB = await request(customerApp.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Cookie', `refresh_token=${deviceB.refreshToken}`)
        .expect(200);
      const rotatedBRefresh = extractRefreshCookie(
        refreshB.headers['set-cookie'] as unknown as string[],
      );
      const rotatedBBearer = `Bearer ${refreshB.body.accessToken}`;

      // Setting Customer B status = 'SUSPENDED' rejects /sessions (401) and /refresh (401 REFRESH_TOKEN_REVOKED).
      await dataSource.query(
        "UPDATE customer SET status = 'SUSPENDED' WHERE id = $1",
        [customerB],
      );
      await request(customerApp.getHttpServer())
        .get('/api/v1/auth/sessions')
        .set('Authorization', rotatedBBearer)
        .expect(401);
      const suspendedRefresh = await request(customerApp.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Cookie', `refresh_token=${rotatedBRefresh}`)
        .expect(401);
      expect(suspendedRefresh.body.error.code).toBe('REFRESH_TOKEN_REVOKED');

      // Re-activate Customer B, issue a fresh session, then set disabled_at = now() -> 401 on /sessions and 401 REFRESH_TOKEN_REVOKED on /refresh.
      await dataSource.query(
        "UPDATE customer SET status = 'ACTIVE' WHERE id = $1",
        [customerB],
      );
      const freshB = await issuer.issueCustomerSession({
        customerId: customerB,
        ipHash: customerIp,
      });
      await dataSource.query(
        'UPDATE customer SET disabled_at = now() WHERE id = $1',
        [customerB],
      );
      await request(customerApp.getHttpServer())
        .get('/api/v1/auth/sessions')
        .set('Authorization', `Bearer ${freshB.accessToken}`)
        .expect(401);
      const disabledCustomerRefresh = await request(customerApp.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Cookie', `refresh_token=${freshB.refreshToken}`)
        .expect(401);
      expect(disabledCustomerRefresh.body.error.code).toBe(
        'REFRESH_TOKEN_REVOKED',
      );

      // Presenting a PLATFORM_ADMIN session's token to POST /api/v1/auth/refresh returns 401 REFRESH_TOKEN_INVALID (never 500).
      const platformAdminId = shortId('plat');
      const platformUsername = `plat.${randomUUID().slice(0, 8)}`;
      const platformRawToken = `plat_tok_${randomUUID()}`;
      const hasher = new Argon2PasswordHasher();
      await dataSource.query(
        'INSERT INTO platform_admin (id, username, password_hash) VALUES ($1, $2, $3)',
        [platformAdminId, platformUsername, await hasher.hash(PASSWORD)],
      );
      extraPlatformAdminIds.push(platformAdminId);
      await dataSource.query(
        `INSERT INTO auth_session
           (id, subject_kind, platform_admin_id, family_id, refresh_token_hash, expires_at)
         VALUES ($1, 'PLATFORM_ADMIN', $2, $3, $4, now() + interval '1 hour')`,
        [
          shortId('ses'),
          platformAdminId,
          shortId('fam'),
          identifierHash(platformRawToken),
        ],
      );

      const platformRefreshRes = await request(customerApp.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Cookie', `refresh_token=${platformRawToken}`)
        .expect(401);
      expect(platformRefreshRes.body.error.code).toBe('REFRESH_TOKEN_INVALID');
    } finally {
      await customerApp.close();
    }
  }, 30_000);

  describe('across the whole auth flow', () => {
    type Method = 'get' | 'post' | 'delete';
    const PLATFORM_LOGIN = '/api/v1/auth/platform/login';
    const REGISTER = '/api/v1/auth/register';
    const LOGIN = '/api/v1/auth/login';
    const REFRESH = '/api/v1/auth/refresh';
    const LOGOUT = '/api/v1/auth/logout';
    const SESSIONS = '/api/v1/auth/sessions';
    const JWKS = '/.well-known/jwks.json';

    const flowPassword = `flow-secret-${randomUUID()}`;
    const wrongPassword = `wrong-secret-${randomUUID()}`;
    const canary = `canary-${randomUUID()}`;
    const calls: {
      method: Method;
      path: string;
      response: request.Response;
    }[] = [];
    const tokens: string[] = [];
    let logs = '';
    let document: OpenAPIObject;

    beforeAll(async () => {
      const capture = captureLogs();
      let flowApp: INestApplication | undefined;
      try {
        flowApp = await createAuthApp(
          {
            LOG_LEVEL: 'trace',
            LOGIN_IP_LIMIT: '1000',
            MERCHANT_SIGNUP_IP_LIMIT: '3',
          },
          new ConsoleLogger(),
        );
        await flowApp.listen(0, '127.0.0.1');
        document = createOpenApiDocument(flowApp);
        const server = flowApp.getHttpServer();

        const send = async (
          method: Method,
          path: string,
          status: number,
          options: { body?: object; bearer?: string; cookie?: string } = {},
        ) => {
          const pending = request(server)[method](path);
          if (options.bearer)
            pending.set('Authorization', `Bearer ${options.bearer}`);
          if (options.cookie)
            pending.set('Cookie', `refresh_token=${options.cookie}`);
          const response = await (options.body
            ? pending.send(options.body)
            : pending);
          expect([method, path, response.status]).toEqual([
            method,
            path,
            status,
          ]);
          calls.push({ method, path, response });
          if (response.body.accessToken) tokens.push(response.body.accessToken);
          return response;
        };
        const cookieOf = (response: request.Response) => {
          const token = extractRefreshCookie(
            response.headers['set-cookie'] as unknown as string[],
          );
          tokens.push(token);
          return token;
        };

        const flowEmail = `flow-${randomUUID()}@shop.co.th`;
        const flowUsername = `flow.${randomUUID().slice(0, 8)}`;
        extraEmails.push(
          flowEmail,
          `platform:${flowUsername}`,
          `platform:missing.${flowUsername}`,
        );
        const registration = {
          email: flowEmail,
          password: flowPassword,
          displayName: 'Flow Owner',
        };
        const registered = await send('post', REGISTER, 201, {
          body: registration,
        });
        extraAdminIds.push(registered.body.adminId);
        await send('post', REGISTER, 400, {
          body: { ...registration, email: 'not-an-email' },
        });
        await send('post', REGISTER, 409, { body: registration });
        await send('post', REGISTER, 409, { body: registration });
        await send('post', REGISTER, 429, { body: registration });

        const credentials = { email: flowEmail, password: flowPassword };
        const login = await send('post', LOGIN, 200, { body: credentials });
        await send('post', LOGIN, 400, { body: { password: flowPassword } });
        await send('post', LOGIN, 401, {
          body: { email: flowEmail, password: wrongPassword },
        });

        await send('get', JWKS, 200);
        await send('get', SESSIONS, 401);
        await send('get', SESSIONS, 200, { bearer: login.body.accessToken });

        await send('post', REFRESH, 401);
        const firstCookie = cookieOf(login);
        const refreshed = await send('post', REFRESH, 200, {
          cookie: firstCookie,
        });
        const secondCookie = cookieOf(refreshed);
        await send('post', REFRESH, 401, { cookie: firstCookie });
        await send('post', REFRESH, 401, { cookie: secondCookie });
        await send('get', SESSIONS, 401, {
          bearer: refreshed.body.accessToken,
        });

        const second = await send('post', LOGIN, 200, { body: credentials });
        const expiredCookie = cookieOf(second);
        await dataSource.query(
          `UPDATE auth_session
              SET created_at = now() - interval '2 hours',
                  expires_at = now() - interval '1 hour'
            WHERE refresh_token_hash = $1`,
          [identifierHash(expiredCookie)],
        );
        await send('post', REFRESH, 401, { cookie: expiredCookie });

        const third = await send('post', LOGIN, 200, { body: credentials });
        cookieOf(third);
        await send('post', LOGOUT, 401);
        await send('post', LOGOUT, 204, { bearer: third.body.accessToken });

        const fourth = await send('post', LOGIN, 200, { body: credentials });
        cookieOf(fourth);
        await send('delete', SESSIONS, 204, {
          bearer: fourth.body.accessToken,
        });
        await send('delete', SESSIONS, 401, {
          bearer: fourth.body.accessToken,
        });

        const platformAdminId = shortId('plat');
        await dataSource.query(
          'INSERT INTO platform_admin (id, username, password_hash) VALUES ($1, $2, $3)',
          [
            platformAdminId,
            flowUsername,
            await new Argon2PasswordHasher().hash(flowPassword),
          ],
        );
        extraPlatformAdminIds.push(platformAdminId);
        await send('post', PLATFORM_LOGIN, 200, {
          body: { username: flowUsername, password: flowPassword },
        });
        await send('post', PLATFORM_LOGIN, 400, { body: {} });
        for (const [path, body] of [
          [LOGIN, { email: flowEmail, password: wrongPassword }],
          [
            PLATFORM_LOGIN,
            { username: `missing.${flowUsername}`, password: wrongPassword },
          ],
        ] as const) {
          for (let attempt = 0; attempt < 5; attempt += 1) {
            await send('post', path, 401, { body });
          }
          await send('post', path, 423, { body });
        }

        new Logger('AuthLogCanary').log(`nest-${canary}`);
        flowApp.get(PinoLoggerService).log(`pino-${canary}`, {
          password: flowPassword,
          accessToken: login.body.accessToken,
          refreshToken: firstCookie,
        });
      } finally {
        try {
          await flowApp?.close();
        } finally {
          logs = capture.text();
          capture.restore();
        }
      }
    }, 60_000);

    it('returns only statuses, headers, bodies, and error codes documented in OpenAPI', () => {
      for (const { method, path, response } of calls) {
        expectDocumented(document, method, path, response);
      }

      const refreshCodes = calls
        .filter(
          ({ path, response }) => path === REFRESH && response.status === 401,
        )
        .map(({ response }) => response.body.error.code);
      expect(refreshCodes).toEqual([
        'REFRESH_TOKEN_INVALID',
        'SESSION_COMPROMISED',
        'REFRESH_TOKEN_REVOKED',
        'REFRESH_TOKEN_EXPIRED',
      ]);
    });

    it('documents security schemes and signing outages', () => {
      expect(document.components?.securitySchemes).toMatchObject({
        bearer: { type: 'http', scheme: 'bearer' },
        refresh_token: { type: 'apiKey', in: 'cookie', name: 'refresh_token' },
      });
      expect(document.paths[REFRESH].post?.security).toEqual([
        { refresh_token: [] },
      ]);
      for (const operation of [
        document.paths[LOGOUT].post,
        document.paths[SESSIONS].get,
        document.paths[SESSIONS].delete,
      ]) {
        expect(operation?.security).toEqual([{ bearer: [] }]);
      }
      for (const path of [REGISTER, LOGIN, PLATFORM_LOGIN, REFRESH]) {
        expect(document.paths[path].post?.responses['503']).toMatchObject({
          description: expect.stringContaining('AUTH_UNAVAILABLE'),
        });
      }
    });

    it('never writes passwords, access tokens, or refresh tokens to the logs', () => {
      // Prove both loggers were captured before trusting the absence of secrets.
      expect(logs).toContain(`nest-${canary}`);
      expect(logs).toContain(`pino-${canary}`);
      expect(logs).toContain('[redacted]');

      expect(tokens.length).toBeGreaterThanOrEqual(11);
      const secrets = [flowPassword, wrongPassword, ...tokens];
      expect(secrets.filter((secret) => logs.includes(secret))).toEqual([]);
    });
  });
});
