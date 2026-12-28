import {
  createHash,
  createPublicKey,
  createVerify,
  generateKeyPairSync,
  JsonWebKey as CryptoJsonWebKey,
  randomUUID,
} from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import {
  TOKEN_VERIFIER,
  TokenVerifierPort,
} from '../src/auth/application/ports/token-verifier.port';

const PASSWORD = 'correct-horse-battery-staple';
const VAULT_ADDR = process.env.TEST_VAULT_ADDR ?? 'http://127.0.0.1:8200';
const VAULT_ROOT_TOKEN =
  process.env.TEST_VAULT_ROOT_TOKEN ?? 'feat03-dev-root-token';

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

async function createAppWithEnv(
  overrides: Record<string, string | undefined>,
): Promise<INestApplication> {
  const nextEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete nextEnv[key];
    } else {
      nextEnv[key] = value;
    }
  }
  const env = jest.replaceProperty(process, 'env', nextEnv);
  try {
    const fixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    const app = fixture.createNestApplication({ logger: false });
    // One IPv4 listener: supertest would otherwise bind a new port per request.
    await app.listen(0, '127.0.0.1');
    return app;
  } finally {
    env.restore();
  }
}

async function cleanupAdminRecords(
  dataSource: DataSource,
  adminIds: string[],
  emails: string[],
): Promise<void> {
  if (emails.length > 0) {
    const hashes = emails.map(identifierHash);
    await dataSource.query(
      'DELETE FROM login_lockout WHERE identifier_hash = ANY($1)',
      [hashes],
    );
    await dataSource.query(
      'DELETE FROM login_attempt WHERE identifier_hash = ANY($1)',
      [hashes],
    );
  }
  if (adminIds.length > 0) {
    await dataSource.query(
      'DELETE FROM auth_event WHERE subject_id = ANY($1::text[])',
      [adminIds],
    );
    await dataSource.query(
      'DELETE FROM auth_session WHERE merchant_admin_id = ANY($1::text[]) AND parent_id IS NOT NULL',
      [adminIds],
    );
    await dataSource.query(
      'DELETE FROM auth_session WHERE merchant_admin_id = ANY($1::text[])',
      [adminIds],
    );
    await dataSource.query(
      'DELETE FROM merchant_admin WHERE id = ANY($1::text[])',
      [adminIds],
    );
  }
}

function verifyJwtWithJwk(
  accessToken: string,
  jwk: CryptoJsonWebKey & { kid: string },
): {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
} {
  const parts = accessToken.split('.');
  expect(parts).toHaveLength(3);
  const [headerB64, payloadB64, signatureB64] = parts;

  const header = JSON.parse(
    Buffer.from(headerB64, 'base64url').toString('utf8'),
  ) as Record<string, unknown>;
  const payload = JSON.parse(
    Buffer.from(payloadB64, 'base64url').toString('utf8'),
  ) as Record<string, unknown>;

  const publicKey = createPublicKey({ key: jwk, format: 'jwk' });
  const verifier = createVerify('SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();
  const valid = verifier.verify(
    { key: publicKey, dsaEncoding: 'ieee-p1363' },
    Buffer.from(signatureB64, 'base64url'),
  );
  expect(valid).toBe(true);

  return { header, payload };
}

async function isVaultReachable(): Promise<boolean> {
  try {
    const res = await fetch(`${VAULT_ADDR}/v1/sys/health`);
    return res.ok;
  } catch {
    return false;
  }
}

describe('JWKS and ES256 signing (e2e)', () => {
  describe('Local PEM signing', () => {
    let app: INestApplication;
    let dataSource: DataSource;
    const adminIds: string[] = [];
    const emails: string[] = [];

    beforeAll(async () => {
      const { privateKey } = generateKeyPairSync('ec', {
        namedCurve: 'P-256',
      });
      const pem = privateKey
        .export({ format: 'pem', type: 'pkcs8' })
        .toString();

      app = await createAppWithEnv({
        APP_ENV: 'test',
        AUTH_SIGNING_PRIVATE_KEY_PEM: pem,
        AUTH_VERIFYING_PUBLIC_KEYS_PEM: undefined,
        AUTH_VAULT_ADDR: undefined,
        AUTH_VAULT_TOKEN: undefined,
        AUTH_VAULT_TRANSIT_KEY: undefined,
        AUTH_VAULT_SIGNING_VERSION: undefined,
        AUTH_VAULT_VERIFYING_VERSIONS: undefined,
        AUTH_SIGNING_KEY_ID: undefined,
        AUTH_SIGNING_KMS_REGION: undefined,
        AUTH_VERIFYING_KEY_IDS: undefined,
        AUTH_JWT_ISSUER: undefined,
        AUTH_JWT_AUDIENCE: undefined,
        COUPON_REDEEM_ENABLED: 'false',
      });
      dataSource = app.get(DataSource);
    });

    afterAll(async () => {
      if (dataSource) {
        await cleanupAdminRecords(dataSource, adminIds, emails);
      }
      if (app) {
        await app.close();
      }
    });

    it('publishes an unauthenticated public JWKS that verifies live login tokens', async () => {
      const document = SwaggerModule.createDocument(
        app,
        new DocumentBuilder().addBearerAuth().build(),
      );
      expect(document.paths['/.well-known/jwks.json']?.get?.security).toEqual(
        [],
      );

      const email = `jwks-local-${randomUUID()}@shop.co.th`;
      emails.push(email);

      const regRes = await request(app.getHttpServer())
        .post('/api/v1/auth/register')
        .send({ email, password: PASSWORD, displayName: 'Local Signer Owner' })
        .expect(201);
      adminIds.push((regRes.body as { adminId: string }).adminId);

      const loginRes = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ email, password: PASSWORD })
        .expect(200);
      const { accessToken } = loginRes.body as { accessToken: string };

      const jwksRes = await request(app.getHttpServer())
        .get('/.well-known/jwks.json')
        .expect(200);

      expect(jwksRes.headers['cache-control']).toBe('public, max-age=60');
      expect(JSON.stringify(jwksRes.body)).not.toContain('"d"');

      const body = jwksRes.body as {
        keys: Array<CryptoJsonWebKey & { kid: string }>;
      };
      expect(body.keys).toHaveLength(1);
      const [jwk] = body.keys;
      expect(jwk).toMatchObject({
        kty: 'EC',
        crv: 'P-256',
        alg: 'ES256',
        use: 'sig',
      });
      expect(jwk.kid).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect('d' in jwk).toBe(false);

      const { header } = verifyJwtWithJwk(accessToken, jwk);
      expect(header).toEqual({
        alg: 'ES256',
        typ: 'JWT',
        kid: jwk.kid,
      });
    });
  });

  describe('Live HashiCorp Vault Transit signing in production', () => {
    let vaultAvailable = false;
    let app: INestApplication | undefined;
    let dataSource: DataSource | undefined;
    let transitKeyName: string | undefined;
    let policyName: string | undefined;
    let leastPrivilegeToken: string | undefined;
    const adminIds: string[] = [];
    const emails: string[] = [];

    beforeAll(async () => {
      vaultAvailable = await isVaultReachable();
      if (!vaultAvailable) {
        return;
      }

      transitKeyName = `auth-jwt-${randomUUID()}`;
      policyName = `${transitKeyName}-policy`;

      const createKeyRes = await fetch(
        `${VAULT_ADDR}/v1/transit/keys/${transitKeyName}`,
        {
          method: 'POST',
          headers: {
            'X-Vault-Token': VAULT_ROOT_TOKEN,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ type: 'ecdsa-p256' }),
        },
      );
      if (!createKeyRes.ok) {
        throw new Error(`Failed to create Vault key: ${createKeyRes.status}`);
      }

      const aclPolicy = [
        `path "transit/keys/${transitKeyName}" {`,
        '  capabilities = ["read"]',
        '}',
        `path "transit/sign/${transitKeyName}/sha2-256" {`,
        '  capabilities = ["update"]',
        '}',
      ].join('\n');

      const createPolicyRes = await fetch(
        `${VAULT_ADDR}/v1/sys/policies/acl/${policyName}`,
        {
          method: 'PUT',
          headers: {
            'X-Vault-Token': VAULT_ROOT_TOKEN,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ policy: aclPolicy }),
        },
      );
      if (!createPolicyRes.ok) {
        throw new Error(
          `Failed to create Vault ACL policy: ${createPolicyRes.status}`,
        );
      }

      const createTokenRes = await fetch(`${VAULT_ADDR}/v1/auth/token/create`, {
        method: 'POST',
        headers: {
          'X-Vault-Token': VAULT_ROOT_TOKEN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          policies: [policyName],
          no_default_policy: true,
          ttl: '10m',
          renewable: false,
        }),
      });
      if (!createTokenRes.ok) {
        throw new Error(
          `Failed to create Vault child token: ${createTokenRes.status}`,
        );
      }
      const tokenBody = (await createTokenRes.json()) as {
        auth: { client_token: string };
      };
      leastPrivilegeToken = tokenBody.auth.client_token;

      app = await createAppWithEnv({
        APP_ENV: 'production',
        AUTH_SIGNING_PRIVATE_KEY_PEM: undefined,
        AUTH_VERIFYING_PUBLIC_KEYS_PEM: undefined,
        AUTH_SIGNING_KEY_ID: undefined,
        AUTH_SIGNING_KMS_REGION: undefined,
        AUTH_VERIFYING_KEY_IDS: undefined,
        AUTH_VAULT_ADDR: VAULT_ADDR,
        AUTH_VAULT_TOKEN: leastPrivilegeToken,
        AUTH_VAULT_TRANSIT_KEY: transitKeyName,
        AUTH_VAULT_SIGNING_VERSION: undefined,
        AUTH_VAULT_VERIFYING_VERSIONS: undefined,
        AUTH_JWT_ISSUER: 'reward-platform',
        AUTH_JWT_AUDIENCE: 'reward-platform-api',
        COUPON_REDEEM_ENABLED: 'false',
      });
      dataSource = app.get(DataSource);
    });

    afterAll(async () => {
      if (dataSource) {
        await cleanupAdminRecords(dataSource, adminIds, emails);
      }
      if (app) {
        await app.close();
      }
      if (vaultAvailable) {
        if (leastPrivilegeToken) {
          await fetch(`${VAULT_ADDR}/v1/auth/token/revoke`, {
            method: 'POST',
            headers: {
              'X-Vault-Token': VAULT_ROOT_TOKEN,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ token: leastPrivilegeToken }),
          });
        }
        if (policyName) {
          await fetch(`${VAULT_ADDR}/v1/sys/policies/acl/${policyName}`, {
            method: 'DELETE',
            headers: { 'X-Vault-Token': VAULT_ROOT_TOKEN },
          });
        }
        if (transitKeyName) {
          await fetch(
            `${VAULT_ADDR}/v1/transit/keys/${transitKeyName}/config`,
            {
              method: 'POST',
              headers: {
                'X-Vault-Token': VAULT_ROOT_TOKEN,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ deletion_allowed: true }),
            },
          );
          await fetch(`${VAULT_ADDR}/v1/transit/keys/${transitKeyName}`, {
            method: 'DELETE',
            headers: { 'X-Vault-Token': VAULT_ROOT_TOKEN },
          });
        }
      }
    });

    it('signs tokens via Vault Transit with least-privilege token and verifies without calling Vault', async () => {
      if (process.env.VAULT_E2E_REQUIRED === 'true') {
        expect(vaultAvailable).toBe(true);
      }
      if (!vaultAvailable || !app || !leastPrivilegeToken || !transitKeyName) {
        return;
      }

      const forbiddenRes = await fetch(
        `${VAULT_ADDR}/v1/transit/keys/${transitKeyName}/rotate`,
        {
          method: 'POST',
          headers: { 'X-Vault-Token': leastPrivilegeToken },
        },
      );
      expect(forbiddenRes.status).toBe(403);

      const email = `jwks-vault-${randomUUID()}@shop.co.th`;
      emails.push(email);

      const regRes = await request(app.getHttpServer())
        .post('/api/v1/auth/register')
        .send({ email, password: PASSWORD, displayName: 'Vault Prod Owner' })
        .expect(201);
      adminIds.push((regRes.body as { adminId: string }).adminId);

      const loginRes = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ email, password: PASSWORD })
        .expect(200);
      const { accessToken } = loginRes.body as { accessToken: string };

      const fetchSpy = jest.spyOn(global, 'fetch');
      try {
        const jwksRes = await request(app.getHttpServer())
          .get('/.well-known/jwks.json')
          .expect(200);
        expect(jwksRes.headers['cache-control']).toBe('public, max-age=60');
        expect(JSON.stringify(jwksRes.body)).not.toContain('"d"');

        const sessionsRes = await request(app.getHttpServer())
          .get('/api/v1/auth/sessions')
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(200);
        expect(
          (sessionsRes.body as { sessions: unknown[] }).sessions,
        ).toHaveLength(1);

        const body = jwksRes.body as {
          keys: Array<CryptoJsonWebKey & { kid: string }>;
        };
        expect(body.keys).toHaveLength(1);
        const [jwk] = body.keys;
        expect(jwk.kid).toMatch(/^[A-Za-z0-9_-]{43}$/);

        const { header, payload } = verifyJwtWithJwk(accessToken, jwk);
        expect(header).toEqual({
          alg: 'ES256',
          typ: 'JWT',
          kid: jwk.kid,
        });
        expect(payload).toMatchObject({
          iss: 'reward-platform',
          aud: 'reward-platform-api',
        });

        const verifier = app.get<TokenVerifierPort>(TOKEN_VERIFIER);
        const jwksDurations: number[] = [];
        for (let i = 0; i < 500; i += 1) {
          const started = performance.now();
          const res = await request(app.getHttpServer())
            .get('/.well-known/jwks.json')
            .expect(200);
          jwksDurations.push(performance.now() - started);
          expect((res.body as { keys: unknown[] }).keys).toHaveLength(1);
          await verifier.verify(accessToken);
        }

        const vaultCalls = fetchSpy.mock.calls.filter(([url]) =>
          String(url).startsWith(VAULT_ADDR),
        );
        expect(vaultCalls).toHaveLength(0);

        jwksDurations.sort((a, b) => a - b);
        const p99 = jwksDurations[Math.floor(jwksDurations.length * 0.99)];
        expect(p99).toBeLessThan(10);
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });

  describe('Live 4-stage Vault Transit zero-downtime key rotation in production', () => {
    let vaultAvailable = false;
    let currentApp: INestApplication | undefined;
    let transitKeyName: string | undefined;
    let policyName: string | undefined;
    let leastPrivilegeToken: string | undefined;
    const adminIds: string[] = [];
    const emails: string[] = [];

    async function bootRotationStageApp(
      stageOverrides: Record<string, string | undefined>,
    ): Promise<INestApplication> {
      if (currentApp) {
        await currentApp.close();
        currentApp = undefined;
      }
      currentApp = await createAppWithEnv({
        APP_ENV: 'production',
        AUTH_SIGNING_PRIVATE_KEY_PEM: undefined,
        AUTH_VERIFYING_PUBLIC_KEYS_PEM: undefined,
        AUTH_SIGNING_KEY_ID: undefined,
        AUTH_SIGNING_KMS_REGION: undefined,
        AUTH_VERIFYING_KEY_IDS: undefined,
        AUTH_VAULT_ADDR: VAULT_ADDR,
        AUTH_VAULT_TOKEN: leastPrivilegeToken,
        AUTH_VAULT_TRANSIT_KEY: transitKeyName,
        AUTH_VAULT_SIGNING_VERSION: undefined,
        AUTH_VAULT_VERIFYING_VERSIONS: undefined,
        AUTH_JWT_ISSUER: 'reward-platform',
        AUTH_JWT_AUDIENCE: 'reward-platform-api',
        COUPON_REDEEM_ENABLED: 'false',
        ...stageOverrides,
      });
      return currentApp;
    }

    beforeAll(async () => {
      vaultAvailable = await isVaultReachable();
      if (!vaultAvailable) {
        return;
      }

      transitKeyName = `auth-rot-${randomUUID()}`;
      policyName = `${transitKeyName}-policy`;

      const createKeyRes = await fetch(
        `${VAULT_ADDR}/v1/transit/keys/${transitKeyName}`,
        {
          method: 'POST',
          headers: {
            'X-Vault-Token': VAULT_ROOT_TOKEN,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ type: 'ecdsa-p256' }),
        },
      );
      if (!createKeyRes.ok) {
        throw new Error(
          `Failed to create rotation Vault key: ${createKeyRes.status}`,
        );
      }

      const aclPolicy = [
        `path "transit/keys/${transitKeyName}" {`,
        '  capabilities = ["read"]',
        '}',
        `path "transit/sign/${transitKeyName}/sha2-256" {`,
        '  capabilities = ["update"]',
        '}',
      ].join('\n');

      const createPolicyRes = await fetch(
        `${VAULT_ADDR}/v1/sys/policies/acl/${policyName}`,
        {
          method: 'PUT',
          headers: {
            'X-Vault-Token': VAULT_ROOT_TOKEN,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ policy: aclPolicy }),
        },
      );
      if (!createPolicyRes.ok) {
        throw new Error(
          `Failed to create rotation Vault policy: ${createPolicyRes.status}`,
        );
      }

      const createTokenRes = await fetch(`${VAULT_ADDR}/v1/auth/token/create`, {
        method: 'POST',
        headers: {
          'X-Vault-Token': VAULT_ROOT_TOKEN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          policies: [policyName],
          no_default_policy: true,
          ttl: '10m',
          renewable: false,
        }),
      });
      if (!createTokenRes.ok) {
        throw new Error(
          `Failed to create rotation Vault child token: ${createTokenRes.status}`,
        );
      }
      const tokenBody = (await createTokenRes.json()) as {
        auth: { client_token: string };
      };
      leastPrivilegeToken = tokenBody.auth.client_token;
    });

    afterAll(async () => {
      if (currentApp) {
        await cleanupAdminRecords(currentApp.get(DataSource), adminIds, emails);
        await currentApp.close();
        currentApp = undefined;
      }
      if (vaultAvailable) {
        if (leastPrivilegeToken) {
          await fetch(`${VAULT_ADDR}/v1/auth/token/revoke`, {
            method: 'POST',
            headers: {
              'X-Vault-Token': VAULT_ROOT_TOKEN,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ token: leastPrivilegeToken }),
          });
        }
        if (policyName) {
          await fetch(`${VAULT_ADDR}/v1/sys/policies/acl/${policyName}`, {
            method: 'DELETE',
            headers: { 'X-Vault-Token': VAULT_ROOT_TOKEN },
          });
        }
        if (transitKeyName) {
          await fetch(
            `${VAULT_ADDR}/v1/transit/keys/${transitKeyName}/config`,
            {
              method: 'POST',
              headers: {
                'X-Vault-Token': VAULT_ROOT_TOKEN,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ deletion_allowed: true }),
            },
          );
          await fetch(`${VAULT_ADDR}/v1/transit/keys/${transitKeyName}`, {
            method: 'DELETE',
            headers: { 'X-Vault-Token': VAULT_ROOT_TOKEN },
          });
        }
      }
    });

    it('rotates signing keys across Stages 1..4 without logging out active sessions', async () => {
      if (process.env.VAULT_E2E_REQUIRED === 'true') {
        expect(vaultAvailable).toBe(true);
      }
      if (!vaultAvailable || !leastPrivilegeToken || !transitKeyName) {
        return;
      }

      // Stage 1: sign=v1, verify=v1
      const appStage1 = await bootRotationStageApp({});

      const email = `jwks-rot-${randomUUID()}@shop.co.th`;
      emails.push(email);

      const regRes = await request(appStage1.getHttpServer())
        .post('/api/v1/auth/register')
        .send({
          email,
          password: PASSWORD,
          displayName: 'Vault Rotation Owner',
        })
        .expect(201);
      adminIds.push((regRes.body as { adminId: string }).adminId);

      const loginStage1Res = await request(appStage1.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ email, password: PASSWORD })
        .expect(200);
      const tokenV1 = (loginStage1Res.body as { accessToken: string })
        .accessToken;
      const refreshCookie1 = extractRefreshCookie(
        loginStage1Res.headers['set-cookie'] as unknown as string[],
      );

      const jwksStage1 = (
        await request(appStage1.getHttpServer())
          .get('/.well-known/jwks.json')
          .expect(200)
      ).body as { keys: Array<CryptoJsonWebKey & { kid: string }> };
      expect(jwksStage1.keys).toHaveLength(1);
      const [jwk1] = jwksStage1.keys;
      const kid1 = jwk1.kid;
      expect(verifyJwtWithJwk(tokenV1, jwk1).header.kid).toBe(kid1);

      await request(appStage1.getHttpServer())
        .get('/api/v1/auth/sessions')
        .set('Authorization', `Bearer ${tokenV1}`)
        .expect(200);

      // Rotate key in Vault to create v2 (operator action using root token)
      const rotateRes = await fetch(
        `${VAULT_ADDR}/v1/transit/keys/${transitKeyName}/rotate`,
        {
          method: 'POST',
          headers: { 'X-Vault-Token': VAULT_ROOT_TOKEN },
        },
      );
      expect(rotateRes.ok).toBe(true);

      // Stage 2: sign=v1, verify=v1+v2
      const appStage2 = await bootRotationStageApp({
        AUTH_VAULT_SIGNING_VERSION: '1',
      });

      const jwksStage2 = (
        await request(appStage2.getHttpServer())
          .get('/.well-known/jwks.json')
          .expect(200)
      ).body as { keys: Array<CryptoJsonWebKey & { kid: string }> };
      expect(jwksStage2.keys).toHaveLength(2);
      const jwk2FromStage2 = jwksStage2.keys.find((k) => k.kid !== kid1);
      if (!jwk2FromStage2) {
        throw new Error('Expected rotated v2 JWK in Stage 2 JWKS');
      }
      const kid2 = jwk2FromStage2.kid;
      expect(jwksStage2.keys.map((k) => k.kid)).toEqual([kid1, kid2]);

      const loginStage2Res = await request(appStage2.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ email, password: PASSWORD })
        .expect(200);
      const tokenStage2 = (loginStage2Res.body as { accessToken: string })
        .accessToken;
      expect(verifyJwtWithJwk(tokenStage2, jwk1).header.kid).toBe(kid1);

      await request(appStage2.getHttpServer())
        .get('/api/v1/auth/sessions')
        .set('Authorization', `Bearer ${tokenV1}`)
        .expect(200);

      // Stage 3: sign=v2, verify=v1+v2
      const appStage3 = await bootRotationStageApp({
        AUTH_VAULT_SIGNING_VERSION: '2',
      });

      const jwksStage3 = (
        await request(appStage3.getHttpServer())
          .get('/.well-known/jwks.json')
          .expect(200)
      ).body as { keys: Array<CryptoJsonWebKey & { kid: string }> };
      expect(jwksStage3.keys.map((k) => k.kid)).toEqual([kid2, kid1]);

      await request(appStage3.getHttpServer())
        .get('/api/v1/auth/sessions')
        .set('Authorization', `Bearer ${tokenV1}`)
        .expect(200);

      const refreshRes = await request(appStage3.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Cookie', `refresh_token=${refreshCookie1}`)
        .expect(200);
      const tokenV2 = (refreshRes.body as { accessToken: string }).accessToken;
      expect(verifyJwtWithJwk(tokenV2, jwk2FromStage2).header.kid).toBe(kid2);

      await request(appStage3.getHttpServer())
        .get('/api/v1/auth/sessions')
        .set('Authorization', `Bearer ${tokenV2}`)
        .expect(200);

      // Stage 4: sign=v2, verify=v2 (v1 retired)
      const appStage4 = await bootRotationStageApp({
        AUTH_VAULT_SIGNING_VERSION: '2',
        AUTH_VAULT_VERIFYING_VERSIONS: '2',
      });

      const jwksStage4 = (
        await request(appStage4.getHttpServer())
          .get('/.well-known/jwks.json')
          .expect(200)
      ).body as { keys: Array<CryptoJsonWebKey & { kid: string }> };
      expect(jwksStage4.keys).toHaveLength(1);
      expect(jwksStage4.keys[0].kid).toBe(kid2);

      await request(appStage4.getHttpServer())
        .get('/api/v1/auth/sessions')
        .set('Authorization', `Bearer ${tokenV1}`)
        .expect(401);

      await request(appStage4.getHttpServer())
        .get('/api/v1/auth/sessions')
        .set('Authorization', `Bearer ${tokenV2}`)
        .expect(200);
    });
  });
});
