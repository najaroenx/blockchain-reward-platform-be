import { createHash, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { performance } from 'node:perf_hooks';
import { KMSClient } from '@aws-sdk/client-kms';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@app/config';
import { computeAddress, keccak256, SigningKey, toUtf8Bytes } from 'ethers';
import * as request from 'supertest';
import { DataSource, EntityManager } from 'typeorm';
import { AppModule } from '../src/app.module';
import {
  TOKEN_SIGNER,
  TokenSignerPort,
} from '../src/auth/application/ports/token-signer.port';
import { Argon2PasswordHasher } from '../src/auth/infrastructure/hashing/argon2-password-hasher';
import { sha256Hex } from '../src/common/hash.util';
import { canonicalJson } from '../src/idempotency/idempotency-request';
import { createOpenApiDocument } from '../src/openapi';
import {
  normalizeKmsKeyId,
  signDigestWithKms,
} from '../../worker/src/infrastructure/kms-digest-signer';

interface KmsLocalInstance {
  server: Server;
  keys: Map<
    string,
    { description: string; publicKey: string; privateKeyHex: string }
  >;
  setLatencyMs: (ms: number) => void;
}

/* eslint-disable @typescript-eslint/no-var-requires */
const { createKmsLocalServer } =
  require('../../../scripts/merchant-local/kms.cjs') as {
    createKmsLocalServer: (options?: {
      region?: string;
      latencyMs?: number;
    }) => KmsLocalInstance;
  };
/* eslint-enable @typescript-eslint/no-var-requires */

const v1Route = '/v1/merchants';
const apiRoute = '/api/v1/merchants';
const password = 'fixture-only-password-123';
const kmsRegion = 'ap-southeast-1';

function percentile95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[idx];
}

describe('Merchant onboarding & GET projection (BE-0303a + BE-0304, PostgreSQL + kms-local e2e)', () => {
  let app: INestApplication;
  let db: DataSource;
  let signer: TokenSignerPort;
  let kmsClient: KMSClient;
  let kmsEndpoint: string;
  let kmsServer: Server;
  let kmsKeys: Map<
    string,
    { description: string; publicKey: string; privateKeyHex: string }
  >;
  let setKmsLatencyMs: (ms: number) => void;

  const savedEnv = new Map<string, string | undefined>();
  let ipCounter = 0;

  const scopes: string[] = [];
  const operationIds: string[] = [];
  const merchantIds: string[] = [];
  const registeredAdminIds: string[] = [];
  const registeredEmails: string[] = [];
  const platformAdminIds: string[] = [];
  const customerIds: string[] = [];
  const challengeIds: string[] = [];
  const sessionIds: string[] = [];

  function setEnvVar(key: string, value: string | undefined) {
    if (!savedEnv.has(key)) {
      savedEnv.set(key, process.env[key]);
    }
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  async function buildApp(envOverrides: Record<string, string | undefined>) {
    const previous = new Map<string, string | undefined>();
    for (const [k, v] of Object.entries(envOverrides)) {
      previous.set(k, process.env[k]);
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
    try {
      const moduleRef = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      const instance = moduleRef.createNestApplication({ logger: false });
      await instance.init();
      return instance;
    } finally {
      for (const [k, v] of previous.entries()) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
    }
  }

  async function registerAndLogin(label = 'owner') {
    ipCounter += 1;
    const email = `${label}-${randomUUID()}@example.test`;
    registeredEmails.push(email);

    const reg = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .set(
        'X-Forwarded-For',
        `198.51.${Math.floor(ipCounter / 200) + 1}.${(ipCounter % 200) + 1}`,
      )
      .send({
        email,
        password,
        displayName: `Admin ${label}`,
      })
      .expect(201);
    const adminId: string = reg.body.adminId;
    registeredAdminIds.push(adminId);
    scopes.push(`merchant_admin:${adminId}`);

    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set(
        'X-Forwarded-For',
        `203.0.${Math.floor(ipCounter / 200) + 1}.${(ipCounter % 200) + 1}`,
      )
      .send({ email, password })
      .expect(200);
    const setCookies = login.headers['set-cookie'] as unknown as string[];
    const refreshCookie = setCookies
      ?.find((cookie) => cookie.startsWith('refresh_token='))
      ?.split(';')[0];
    if (!refreshCookie) {
      throw new Error('Expected refresh_token cookie from login');
    }

    return {
      adminId,
      email,
      accessToken: login.body.accessToken as string,
      bearer: `Bearer ${login.body.accessToken as string}`,
      refreshCookie,
    };
  }

  async function seedPlatformAdminBearer(): Promise<string> {
    const platformId = 'plat_' + randomUUID().replaceAll('-', '').slice(0, 12);
    const sessionId = 'ses_' + randomUUID().replaceAll('-', '').slice(0, 12);
    const username = 'plat_' + randomUUID().slice(0, 8);
    const passwordHash = await new Argon2PasswordHasher().hash(password);

    await db.query(
      'INSERT INTO platform_admin (id, username, password_hash) VALUES ($1, $2, $3)',
      [platformId, username, passwordHash],
    );
    platformAdminIds.push(platformId);

    await db.query(
      `INSERT INTO auth_session
         (id, subject_kind, platform_admin_id, family_id, refresh_token_hash, expires_at)
       VALUES ($1, 'PLATFORM_ADMIN', $2, $1, $3, now() + interval '1 hour')`,
      [sessionId, platformId, sha256Hex(sessionId)],
    );
    sessionIds.push(sessionId);

    const token = await signer.sign(
      { kind: 'PLATFORM_ADMIN', id: platformId },
      sessionId,
      900,
    );
    return `Bearer ${token}`;
  }

  async function seedCustomerBearer(): Promise<string> {
    const customerId = 'cus_' + randomUUID().replaceAll('-', '').slice(0, 12);
    const challengeId = 'ch_' + randomUUID().replaceAll('-', '').slice(0, 12);
    const sessionId = 'ses_' + randomUUID().replaceAll('-', '').slice(0, 12);
    const phone =
      '+669' + String(parseInt(randomUUID().slice(0, 6), 16)).padStart(8, '0');

    await db.query(
      `INSERT INTO otp_challenge
         (id, phone_e164, code_hash, pepper_ref, status, expires_at, verified_at)
       VALUES ($1, $2, $3, 'kms://otp-pepper/v1', 'VERIFIED', now() + interval '1 hour', now())`,
      [challengeId, phone, sha256Hex(challengeId)],
    );
    challengeIds.push(challengeId);

    await db.query(
      `INSERT INTO customer (id, phone_e164, phone_verified_at, verified_challenge_id)
       VALUES ($1, $2, now(), $3)`,
      [customerId, phone, challengeId],
    );
    customerIds.push(customerId);

    await db.query(
      `INSERT INTO auth_session
         (id, subject_kind, customer_id, family_id, refresh_token_hash, expires_at)
       VALUES ($1, 'CUSTOMER', $2, $1, $3, now() + interval '1 hour')`,
      [sessionId, customerId, sha256Hex(sessionId)],
    );
    sessionIds.push(sessionId);

    const token = await signer.sign(
      { kind: 'CUSTOMER', id: customerId },
      sessionId,
      900,
    );
    return `Bearer ${token}`;
  }

  function recordCreatedMerchant(body: {
    merchantId?: string;
    provisioning?: { operationId?: string };
  }) {
    if (body.merchantId) {
      merchantIds.push(body.merchantId);
      scopes.push(`merchant:${body.merchantId}`);
    }
    if (body.provisioning?.operationId) {
      operationIds.push(body.provisioning.operationId);
    }
  }

  beforeAll(async () => {
    const kms = createKmsLocalServer({ region: kmsRegion });
    kmsServer = kms.server;
    kmsKeys = kms.keys;
    setKmsLatencyMs = kms.setLatencyMs;
    await new Promise<void>((resolve) =>
      kmsServer.listen(0, '127.0.0.1', resolve),
    );
    const { port } = kmsServer.address() as AddressInfo;
    kmsEndpoint = `http://127.0.0.1:${port}`;
    kmsClient = new KMSClient({
      region: kmsRegion,
      endpoint: kmsEndpoint,
      credentials: {
        accessKeyId: 'local-only',
        secretAccessKey: 'local-only',
      },
      maxAttempts: 1,
    });

    setEnvVar('MERCHANT_SIGNUP_IP_LIMIT', '500');
    setEnvVar('MERCHANT_WALLET_KMS_REGION', kmsRegion);
    setEnvVar('AWS_ENDPOINT_URL_KMS', kmsEndpoint);
    setEnvVar('AWS_ACCESS_KEY_ID', 'local-only');
    setEnvVar('AWS_SECRET_ACCESS_KEY', 'local-only');
    setEnvVar('AWS_EC2_METADATA_DISABLED', 'true');
    setEnvVar('TRUSTED_PROXY_ADDRESSES', '127.0.0.1,::ffff:127.0.0.1');

    app = await buildApp({});
    db = app.get(DataSource);
    signer = app.get<TokenSignerPort>(TOKEN_SIGNER);
  });

  afterEach(async () => {
    setKmsLatencyMs(0);
    if (scopes.length > 0) {
      await db.query(
        'DELETE FROM idempotency_key WHERE scope = ANY($1::text[])',
        [scopes],
      );
      await db.query(
        'DELETE FROM operation WHERE actor_scope = ANY($1::text[])',
        [scopes.splice(0)],
      );
    }
    if (operationIds.length > 0) {
      await db.query('DELETE FROM operation WHERE id = ANY($1::text[])', [
        operationIds.splice(0),
      ]);
    }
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
    if (sessionIds.length > 0) {
      await db.query('DELETE FROM auth_session WHERE id = ANY($1::text[])', [
        sessionIds.splice(0),
      ]);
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
    if (platformAdminIds.length > 0) {
      const ids = platformAdminIds.splice(0);
      await db.query(
        'DELETE FROM auth_event WHERE subject_id = ANY($1::text[])',
        [ids],
      );
      await db.query('DELETE FROM platform_admin WHERE id = ANY($1::text[])', [
        ids,
      ]);
    }
    if (customerIds.length > 0) {
      const ids = customerIds.splice(0);
      await db.query(
        'DELETE FROM auth_event WHERE subject_id = ANY($1::text[])',
        [ids],
      );
      await db.query('DELETE FROM customer WHERE id = ANY($1::text[])', [ids]);
    }
    if (challengeIds.length > 0) {
      await db.query('DELETE FROM otp_challenge WHERE id = ANY($1::text[])', [
        challengeIds.splice(0),
      ]);
    }
    if (merchantIds.length > 0) {
      const ids = merchantIds.splice(0);
      await db.query(
        "DELETE FROM wallet WHERE owner_kind = 'MERCHANT' AND owner_id = ANY($1::text[])",
        [ids],
      );
      await db.query(
        'DELETE FROM merchant_admin WHERE merchant_id = ANY($1::text[])',
        [ids],
      );
      await db.query('DELETE FROM merchant WHERE id = ANY($1::text[])', [ids]);
    }
  });

  afterAll(async () => {
    kmsClient?.destroy();
    await app?.close();
    await new Promise<void>((resolve) => kmsServer?.close(() => resolve()));
    for (const [key, value] of savedEnv.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it('enforces Sequence Steps 1..6 pre-checks (401, 403 roles/disabled, 400 Idempotency-Key & body bounds) without creating KMS keys', async () => {
    const keysBefore = kmsKeys.size;

    for (const path of [v1Route, apiRoute]) {
      const noAuth = await request(app.getHttpServer())
        .post(path)
        .set('Idempotency-Key', randomUUID())
        .send({ name: 'Unauthenticated Shop' })
        .expect(401);
      expect(noAuth.body.error.code).toBe('UNAUTHENTICATED');

      const badJwt = await request(app.getHttpServer())
        .post(path)
        .set('Authorization', 'Bearer malformed.jwt.value')
        .set('Idempotency-Key', randomUUID())
        .send({ name: 'Malformed Token Shop' })
        .expect(401);
      expect(badJwt.body.error.code).toBe('UNAUTHENTICATED');
    }

    const customerBearer = await seedCustomerBearer();
    const platformBearer = await seedPlatformAdminBearer();

    for (const bearer of [customerBearer, platformBearer]) {
      const forbidden = await request(app.getHttpServer())
        .post(v1Route)
        .set('Authorization', bearer)
        .send({})
        .expect(403);
      expect(forbidden.body.error.code).toBe('FORBIDDEN');
    }

    const owner = await registerAndLogin('validation');

    // Step 2 runs BEFORE body validation: missing Idempotency-Key returns IDEMPOTENCY_KEY_REQUIRED even with bad body
    const missingKey = await request(app.getHttpServer())
      .post(v1Route)
      .set('Authorization', owner.bearer)
      .send({})
      .expect(400);
    expect(missingKey.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    const emptyKey = await request(app.getHttpServer())
      .post(v1Route)
      .set('Authorization', owner.bearer)
      .set('Idempotency-Key', '')
      .send({ name: 'Valid Name' })
      .expect(400);
    expect(emptyKey.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    for (const badKey of ['short', '1234567', 'k'.repeat(256)]) {
      const res = await request(app.getHttpServer())
        .post(v1Route)
        .set('Authorization', owner.bearer)
        .set('Idempotency-Key', badKey)
        .send({ name: 'Valid Name' })
        .expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    }

    for (const badBody of [
      {},
      [],
      { name: '   ' },
      { name: 'ก'.repeat(201) },
      {
        name: 'Legacy Admin Field',
        admin: {
          email: owner.email,
          password,
          displayName: 'Should Reject',
        },
      },
    ]) {
      const res = await request(app.getHttpServer())
        .post(v1Route)
        .set('Authorization', owner.bearer)
        .set('Idempotency-Key', randomUUID())
        .send(badBody)
        .expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    }

    // Disabled admin check happens BEFORE session revocation check -> 403 ACCOUNT_DISABLED
    await db.query(
      'UPDATE merchant_admin SET disabled_at = now() WHERE id = $1',
      [owner.adminId],
    );
    const disabledRes = await request(app.getHttpServer())
      .post(v1Route)
      .set('Authorization', owner.bearer)
      .set('Idempotency-Key', randomUUID())
      .send({ name: 'Disabled Admin Shop' })
      .expect(403);
    expect(disabledRes.body.error.code).toBe('ACCOUNT_DISABLED');

    await db.query(
      'UPDATE merchant_admin SET disabled_at = NULL WHERE id = $1',
      [owner.adminId],
    );
    await db.query(
      "UPDATE auth_session SET revoked_at = now(), revoked_reason = 'LOGOUT' WHERE merchant_admin_id = $1",
      [owner.adminId],
    );
    const revokedRes = await request(app.getHttpServer())
      .post(v1Route)
      .set('Authorization', owner.bearer)
      .set('Idempotency-Key', randomUUID())
      .send({ name: 'Revoked Session Shop' })
      .expect(401);
    expect(revokedRes.body.error.code).toBe('UNAUTHENTICATED');

    expect(kmsKeys.size).toBe(keysBefore);
  });

  it('provisions a live secp256k1 KMS wallet, recovers exact address via signDigestWithKms, replays 201 with 0 extra keys, and rejects conflicts / second shop with 0 extra keys', async () => {
    const owner = await registerAndLogin('kms-roundtrip');
    const keysBefore = kmsKeys.size;
    const maxLenName = 'ร'.repeat(200);
    const key = randomUUID();

    const created = await request(app.getHttpServer())
      .post(v1Route)
      .set('Authorization', owner.bearer)
      .set('Idempotency-Key', key)
      .send({ name: `  ${maxLenName}  ` })
      .expect(201);
    recordCreatedMerchant(created.body);

    expect(created.headers.location).toBe(
      `${v1Route}/${created.body.merchantId as string}`,
    );
    expect(created.headers['cache-control']).toBe('no-store');
    expect(created.body).toMatchObject({
      merchantId: expect.stringMatching(/^mch_[0-9a-z]{6,}$/),
      name: maxLenName,
      status: 'PENDING',
      admin: { adminId: owner.adminId },
      wallet: {
        address: expect.stringMatching(/^0x[0-9a-f]{40}$/),
        ready: false,
      },
      provisioning: {
        operationId: expect.stringMatching(/^op_[0-9a-z]{6,}$/),
        status: 'PENDING',
      },
    });
    expect(created.body.admin).toEqual({ adminId: owner.adminId });
    expect(kmsKeys.size).toBe(keysBefore + 1);

    const [walletRow] = await db.query<
      Array<{
        address: string;
        key_ref: string;
        kms_key_ref: string | null;
        status: string;
      }>
    >(
      "SELECT address, key_ref, kms_key_ref, status FROM wallet WHERE owner_kind = 'MERCHANT' AND owner_id = $1",
      [created.body.merchantId],
    );
    expect(walletRow).toEqual({
      address: created.body.wallet.address,
      key_ref: expect.stringMatching(
        /^kms:\/\/arn:aws:kms:ap-southeast-1:000000000000:key\//,
      ),
      kms_key_ref: expect.stringMatching(
        /^kms:\/\/arn:aws:kms:ap-southeast-1:000000000000:key\//,
      ),
      status: 'REQUESTED',
    });

    // Sign a 32-byte keccak256 digest via signDigestWithKms against kms-local (full ARN and bare UUID)
    const digest = keccak256(toUtf8Bytes('merchant-provision-approval-test'));
    const sigByArn = await signDigestWithKms(
      kmsClient,
      digest,
      walletRow.key_ref,
      walletRow.address,
    );
    expect(
      computeAddress(
        SigningKey.recoverPublicKey(digest, sigByArn),
      ).toLowerCase(),
    ).toBe(walletRow.address);

    const keyUuid = normalizeKmsKeyId(walletRow.key_ref).split('/').pop() ?? '';
    expect(keyUuid.length).toBeGreaterThan(0);
    const sigByUuid = await signDigestWithKms(
      kmsClient,
      digest,
      keyUuid,
      walletRow.address,
    );
    expect(
      computeAddress(
        SigningKey.recoverPublicKey(digest, sigByUuid),
      ).toLowerCase(),
    ).toBe(walletRow.address);

    // Replay with same Idempotency-Key + same name on /api/v1/merchants after merchant_id is bound -> 201 & 0 new KMS keys
    const replay = await request(app.getHttpServer())
      .post(apiRoute)
      .set('Authorization', owner.bearer)
      .set('Idempotency-Key', key)
      .send({ name: maxLenName })
      .expect(201);
    expect(replay.body).toEqual(created.body);
    expect(replay.headers.location).toBe(
      `${apiRoute}/${created.body.merchantId as string}`,
    );
    expect(kmsKeys.size).toBe(keysBefore + 1);

    // Same Idempotency-Key + different name -> 409 IDEMPOTENCY_KEY_REUSED & 0 new KMS keys
    const reusedConflict = await request(app.getHttpServer())
      .post(v1Route)
      .set('Authorization', owner.bearer)
      .set('Idempotency-Key', key)
      .send({ name: 'Different Name' })
      .expect(409);
    expect(reusedConflict.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(kmsKeys.size).toBe(keysBefore + 1);

    // Fresh Idempotency-Key when admin already has a merchant -> 409 ADMIN_ALREADY_HAS_MERCHANT & 0 new KMS keys & rolled-back rows
    const freshKey = randomUUID();
    const secondShop = await request(app.getHttpServer())
      .post(v1Route)
      .set('Authorization', owner.bearer)
      .set('Idempotency-Key', freshKey)
      .send({ name: 'Second Shop Attempt' })
      .expect(409);
    expect(secondShop.body.error.code).toBe('ADMIN_ALREADY_HAS_MERCHANT');
    expect(kmsKeys.size).toBe(keysBefore + 1);

    const [leftover] = await db.query<
      Array<{ merchants: number; keys: number }>
    >(
      `SELECT
        (SELECT count(*)::int FROM merchant WHERE name = 'Second Shop Attempt') AS merchants,
        (SELECT count(*)::int FROM idempotency_key WHERE scope = $1 AND key = $2) AS keys`,
      [`merchant_admin:${owner.adminId}`, freshKey],
    );
    expect(leftover).toEqual({ merchants: 0, keys: 0 });
  });

  it('handles 20 concurrent POST /v1/merchants retries with 1 KMS key, 1 merchant, 1 outbox row, and Retry-After: 1 on 409 IDEMPOTENCY_KEY_IN_PROGRESS', async () => {
    const owner = await registerAndLogin('concurrent');
    const key = randomUUID();
    const shopName = 'Concurrent Shop ' + randomUUID();
    const scope = `merchant_admin:${owner.adminId}`;
    const reference = createHash('sha256')
      .update(JSON.stringify([scope, key]))
      .digest('hex');

    // Add brief KMS latency so concurrent contenders deterministically observe in-progress lock
    setKmsLatencyMs(25);
    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        request(app.getHttpServer())
          .post(v1Route)
          .set('Authorization', owner.bearer)
          .set('Idempotency-Key', key)
          .send({ name: shopName }),
      ),
    );
    setKmsLatencyMs(0);

    const created = responses.find((r) => r.status === 201);
    if (!created) {
      throw new Error('Expected HTTP 201 among concurrent requests');
    }
    recordCreatedMerchant(created.body);

    const inProgress = responses.filter((r) => r.status === 409);
    expect(inProgress.length).toBeGreaterThan(0);
    for (const res of responses) {
      if (res.status === 201) {
        expect(res.body).toEqual(created.body);
      } else {
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_IN_PROGRESS');
        expect(res.headers['retry-after']).toBe('1');
      }
    }

    const kmsCountRes = await fetch(
      `${kmsEndpoint}/fixture/key-count/${reference}`,
    );
    expect(await kmsCountRes.json()).toEqual({ count: 1 });

    const [dbCounts] = await db.query(
      `SELECT
        (SELECT count(*)::int FROM merchant WHERE id = $1) AS merchants,
        (SELECT count(*)::int FROM wallet WHERE owner_kind = 'MERCHANT' AND owner_id = $1) AS wallets,
        (SELECT count(*)::int FROM operation WHERE actor_scope = $2 AND subject_id = $1) AS operations,
        (SELECT count(*)::int FROM operation_step WHERE operation_id = $3) AS steps,
        (SELECT count(*)::int FROM operation_event WHERE operation_id = $3 AND actor = 'MERCHANT_ADMIN') AS events,
        (SELECT count(*)::int FROM outbox WHERE operation_id = $3 AND topic = 'merchant.provision.v1') AS outbox,
        (SELECT count(*)::int FROM idempotency_key WHERE scope = $4 AND key = $5 AND fingerprint = $6) AS keys`,
      [
        created.body.merchantId,
        `merchant:${created.body.merchantId as string}`,
        created.body.provisioning.operationId,
        scope,
        key,
        sha256Hex(canonicalJson({ name: shopName })),
      ],
    );
    expect(dbCounts).toEqual({
      merchants: 1,
      wallets: 1,
      operations: 1,
      steps: 2,
      events: 1,
      outbox: 1,
      keys: 1,
    });
  }, 20_000);

  it('returns 503 WALLET_UNAVAILABLE with 0 DB rows when KMS is unreachable and rolls back cleanly on outbox failure', async () => {
    const owner = await registerAndLogin('kms-down');
    const key = randomUUID();
    const shopName = 'KMS Down ' + randomUUID();

    const previousEndpoint = process.env.AWS_ENDPOINT_URL_KMS;
    process.env.AWS_ENDPOINT_URL_KMS = 'http://127.0.0.1:1';
    const downApp = await buildApp({});
    try {
      const unavailable = await request(downApp.getHttpServer())
        .post(v1Route)
        .set('Authorization', owner.bearer)
        .set('Idempotency-Key', key)
        .send({ name: shopName })
        .expect(503);
      expect(unavailable.body.error.code).toBe('WALLET_UNAVAILABLE');
    } finally {
      await downApp.close();
      process.env.AWS_ENDPOINT_URL_KMS = previousEndpoint;
    }

    const [counts] = await db.query(
      `SELECT
        (SELECT count(*)::int FROM merchant WHERE name = $1) AS merchants,
        (SELECT count(*)::int FROM wallet w JOIN merchant m ON m.id = w.owner_id WHERE m.name = $1) AS wallets,
        (SELECT count(*)::int FROM operation o JOIN merchant m ON m.id = o.subject_id WHERE m.name = $1) AS operations,
        (SELECT count(*)::int FROM idempotency_key WHERE scope = $2 AND key = $3) AS keys`,
      [shopName, `merchant_admin:${owner.adminId}`, key],
    );
    expect(counts).toEqual({
      merchants: 0,
      wallets: 0,
      operations: 0,
      keys: 0,
    });

    // Outbox failure rolls back the entire transaction and allows retry
    await db.query(`CREATE FUNCTION feat01_test_fail_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Fixture rejected outbox'; END $$;
      CREATE TRIGGER feat01_test_fail_outbox BEFORE INSERT ON outbox
      FOR EACH ROW WHEN (NEW.topic = 'merchant.provision.v1')
      EXECUTE FUNCTION feat01_test_fail_outbox();`);
    try {
      const failedOutbox = await request(app.getHttpServer())
        .post(v1Route)
        .set('Authorization', owner.bearer)
        .set('Idempotency-Key', key)
        .send({ name: shopName })
        .expect(503);
      expect(failedOutbox.body.error.code).toBe('SIGNUP_UNAVAILABLE');

      const [afterRollback] = await db.query(
        `SELECT
          (SELECT count(*)::int FROM merchant WHERE name = $1) AS merchants,
          (SELECT count(*)::int FROM idempotency_key WHERE scope = $2 AND key = $3) AS keys`,
        [shopName, `merchant_admin:${owner.adminId}`, key],
      );
      expect(afterRollback).toEqual({ merchants: 0, keys: 0 });
    } finally {
      await db.query(
        'DROP TRIGGER feat01_test_fail_outbox ON outbox; DROP FUNCTION feat01_test_fail_outbox();',
      );
    }

    const recovered = await request(app.getHttpServer())
      .post(v1Route)
      .set('Authorization', owner.bearer)
      .set('Idempotency-Key', key)
      .send({ name: shopName })
      .expect(201);
    recordCreatedMerchant(recovered.body);
  });

  it('enforces per-IP signup rate limit using clientIp from trusted proxy headers', async () => {
    const owner1 = await registerAndLogin('rate-1');
    const owner2 = await registerAndLogin('rate-2');
    const sharedClientIp = '198.51.100.250';

    const limitSpy = jest
      .spyOn(app.get(ConfigService), 'merchantSignupIpLimit', 'get')
      .mockReturnValue(1);
    try {
      const first = await request(app.getHttpServer())
        .post(v1Route)
        .set('Authorization', owner1.bearer)
        .set('X-Forwarded-For', sharedClientIp)
        .set('Idempotency-Key', randomUUID())
        .send({ name: 'Rate Shop 1' })
        .expect(201);
      recordCreatedMerchant(first.body);

      const limited = await request(app.getHttpServer())
        .post(v1Route)
        .set('Authorization', owner2.bearer)
        .set('X-Forwarded-For', sharedClientIp)
        .set('Idempotency-Key', randomUUID())
        .send({ name: 'Rate Shop 2' })
        .expect(429);
      expect(limited.body.error.code).toBe('RATE_LIMITED');
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    } finally {
      limitSpy.mockRestore();
    }
  });

  it('secures GET /v1/merchants/:merchantId, /api/v1/merchants/:merchantId, and GET /v1/operations/:operationId (BE-0304)', async () => {
    const shopA = await registerAndLogin('shop-a');
    const shopB = await registerAndLogin('shop-b');
    const unbound = await registerAndLogin('unbound');
    const platformBearer = await seedPlatformAdminBearer();
    const customerBearer = await seedCustomerBearer();

    const createdA = await request(app.getHttpServer())
      .post(v1Route)
      .set('Authorization', shopA.bearer)
      .set('Idempotency-Key', randomUUID())
      .send({ name: 'ร้านกาแฟ A' })
      .expect(201);
    recordCreatedMerchant(createdA.body);
    const merchantA: string = createdA.body.merchantId;
    const operationA: string = createdA.body.provisioning.operationId;

    const createdB = await request(app.getHttpServer())
      .post(apiRoute)
      .set('Authorization', shopB.bearer)
      .set('Idempotency-Key', randomUUID())
      .send({ name: 'ร้านชา B' })
      .expect(201);
    recordCreatedMerchant(createdB.body);
    const merchantB: string = createdB.body.merchantId;

    // Unauthenticated GET -> 401 UNAUTHENTICATED on both routes
    for (const base of [v1Route, apiRoute]) {
      const noAuth = await request(app.getHttpServer())
        .get(`${base}/${merchantA}`)
        .expect(401);
      expect(noAuth.body.error.code).toBe('UNAUTHENTICATED');
    }

    // CUSTOMER -> 403 FORBIDDEN
    const customerRes = await request(app.getHttpServer())
      .get(`${v1Route}/${merchantA}`)
      .set('Authorization', customerBearer)
      .expect(403);
    expect(customerRes.body.error.code).toBe('FORBIDDEN');

    // Own merchant BEFORE /auth/refresh (JWT still lacks merchantId) -> 200 PENDING, wallet.ready=false
    for (const base of [v1Route, apiRoute]) {
      const preRefresh = await request(app.getHttpServer())
        .get(`${base}/${merchantA}`)
        .set('Authorization', shopA.bearer)
        .expect(200);
      expect(preRefresh.headers['cache-control']).toBe('no-store');
      expect(preRefresh.body).toEqual({
        merchantId: merchantA,
        name: 'ร้านกาแฟ A',
        status: 'PENDING',
        createdAt: createdA.body.createdAt,
        activatedAt: null,
        wallet: {
          address: createdA.body.wallet.address,
          ready: false,
        },
      });
    }

    // Own merchant AFTER /auth/refresh (JWT carries merchantId) -> 200
    const refreshed = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Cookie', shopA.refreshCookie)
      .expect(200);
    const postRefreshBearer = `Bearer ${refreshed.body.accessToken as string}`;
    await request(app.getHttpServer())
      .get(`${v1Route}/${merchantA}`)
      .set('Authorization', postRefreshBearer)
      .expect(200);

    // Shop A requesting Shop B -> 403 FORBIDDEN; unbound admin requesting Shop B -> 403 FORBIDDEN
    const crossShop = await request(app.getHttpServer())
      .get(`${v1Route}/${merchantB}`)
      .set('Authorization', postRefreshBearer)
      .expect(403);
    expect(crossShop.body.error.code).toBe('FORBIDDEN');

    const unboundCross = await request(app.getHttpServer())
      .get(`${v1Route}/${merchantB}`)
      .set('Authorization', unbound.bearer)
      .expect(403);
    expect(unboundCross.body.error.code).toBe('FORBIDDEN');

    // Unknown mch_... or malformed ID -> 404 MERCHANT_NOT_FOUND (never 500)
    for (const missingId of [
      'mch_nonexistent99',
      'mch_12',
      'BAD-ID-FORMAT',
      'mch_UPPERCASE',
    ]) {
      const resMerchant = await request(app.getHttpServer())
        .get(`${v1Route}/${missingId}`)
        .set('Authorization', postRefreshBearer)
        .expect(404);
      expect(resMerchant.body.error.code).toBe('MERCHANT_NOT_FOUND');

      const resPlatform = await request(app.getHttpServer())
        .get(`${v1Route}/${missingId}`)
        .set('Authorization', platformBearer)
        .expect(404);
      expect(resPlatform.body.error.code).toBe('MERCHANT_NOT_FOUND');
    }

    // PLATFORM_ADMIN -> 200 on any existing merchant
    const platformView = await request(app.getHttpServer())
      .get(`${v1Route}/${merchantB}`)
      .set('Authorization', platformBearer)
      .expect(200);
    expect(platformView.body.merchantId).toBe(merchantB);

    // GET /v1/operations/:operationId -> 200 PENDING with 2 steps; Shop B -> 404 OPERATION_NOT_FOUND
    const opInitial = await request(app.getHttpServer())
      .get(`/v1/operations/${operationA}`)
      .set('Authorization', postRefreshBearer)
      .expect(200);
    expect(opInitial.body).toMatchObject({
      operationId: operationA,
      kind: 'MERCHANT_PROVISION',
      status: 'PENDING',
      finalizedAt: null,
      steps: [
        {
          index: 1,
          name: 'whitelistMerchant',
          status: 'PENDING',
          txHash: null,
          nonce: null,
        },
        {
          index: 2,
          name: 'setApprovalForAll',
          status: 'PENDING',
          txHash: null,
          nonce: null,
        },
      ],
    });

    const foreignOp = await request(app.getHttpServer())
      .get(`/v1/operations/${operationA}`)
      .set('Authorization', shopB.bearer)
      .expect(404);
    expect(foreignOp.body.error.code).toBe('OPERATION_NOT_FOUND');

    // Simulate step 1 FINALIZED + step 2 SUBMITTED -> GET operation reflects step progress
    const tx1 = '0x' + '11'.repeat(32);
    const tx2 = '0x' + '22'.repeat(32);
    await db.query(
      `UPDATE operation_step
          SET raw_tx = '\\x02f8', tx_hash = $2, nonce = 41, status = 'FINALIZED',
              submitted_at = now(), confirmed_at = now(), finalized_at = now()
        WHERE operation_id = $1 AND step_index = 1`,
      [operationA, tx1],
    );
    await db.query(
      `UPDATE operation_step
          SET raw_tx = '\\x02f9', tx_hash = $2, nonce = 0, status = 'SUBMITTED',
              submitted_at = now()
        WHERE operation_id = $1 AND step_index = 2`,
      [operationA, tx2],
    );
    await db.query("UPDATE operation SET status = 'SUBMITTED' WHERE id = $1", [
      operationA,
    ]);

    const opProgress = await request(app.getHttpServer())
      .get(`/api/v1/operations/${operationA}`)
      .set('Authorization', postRefreshBearer)
      .expect(200);
    expect(opProgress.body).toMatchObject({
      operationId: operationA,
      kind: 'MERCHANT_PROVISION',
      status: 'SUBMITTED',
      steps: [
        {
          index: 1,
          name: 'whitelistMerchant',
          status: 'FINALIZED',
          txHash: tx1,
          nonce: 41,
        },
        {
          index: 2,
          name: 'setApprovalForAll',
          status: 'SUBMITTED',
          txHash: tx2,
          nonce: 0,
        },
      ],
    });

    // Simulate activation (wallet -> LIVE, merchant -> ACTIVE) -> GET merchant returns ACTIVE & wallet.ready=true
    await db.query(
      "UPDATE wallet SET status = 'LIVE', live_at = now() WHERE owner_kind = 'MERCHANT' AND owner_id = $1",
      [merchantA],
    );
    await db.query(
      "UPDATE operation_step SET status = 'FINALIZED', finalized_at = now() WHERE tx_hash = $1",
      [tx2],
    );
    await db.query("UPDATE operation SET status = 'CONFIRMED' WHERE id = $1", [
      operationA,
    ]);
    await db.query(
      "UPDATE merchant SET status = 'ACTIVE', activated_at = now() WHERE id = $1",
      [merchantA],
    );

    const activeRes = await request(app.getHttpServer())
      .get(`${v1Route}/${merchantA}`)
      .set('Authorization', postRefreshBearer)
      .expect(200);
    expect(activeRes.body).toMatchObject({
      merchantId: merchantA,
      name: 'ร้านกาแฟ A',
      status: 'ACTIVE',
      activatedAt: expect.any(String),
      wallet: {
        address: createdA.body.wallet.address,
        ready: true,
      },
    });
  });

  it('lists MERCHANT_PROVISION operations immediately after onboarding before JWT refresh', async () => {
    const unbound = await registerAndLogin('op-admin-scope');

    const created = await request(app.getHttpServer())
      .post(v1Route)
      .set('Authorization', unbound.bearer)
      .set('Idempotency-Key', randomUUID())
      .send({ name: 'Op Scope Shop' })
      .expect(201);
    recordCreatedMerchant(created.body);

    const listRes = await request(app.getHttpServer())
      .get('/v1/operations?kind=MERCHANT_PROVISION')
      .set('Authorization', unbound.bearer)
      .expect(200);
    expect(listRes.body.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operationId: created.body.provisioning.operationId,
          kind: 'MERCHANT_PROVISION',
        }),
      ]),
    );
  });

  it('keeps PostgreSQL transaction hold time well below 200ms KMS RTT and GET p95 < 15ms', async () => {
    const warmupAdmin = await registerAndLogin('perf-warmup');
    const warmupRes = await request(app.getHttpServer())
      .post(v1Route)
      .set('Authorization', warmupAdmin.bearer)
      .set('Idempotency-Key', randomUUID())
      .send({ name: `Perf Warmup ${warmupAdmin.adminId}` })
      .expect(201);
    recordCreatedMerchant(warmupRes.body);

    const admins = [];
    for (let i = 0; i < 20; i += 1) {
      admins.push(await registerAndLogin(`perf-${i}`));
    }

    const txDurationsMs: number[] = [];
    const originalTx = EntityManager.prototype.transaction;
    const txSpy = jest
      .spyOn(EntityManager.prototype, 'transaction')
      .mockImplementation(async function (
        this: EntityManager,
        ...args: Parameters<EntityManager['transaction']>
      ) {
        const started = performance.now();
        try {
          return await Reflect.apply(originalTx, this, args);
        } finally {
          txDurationsMs.push(performance.now() - started);
        }
      });

    setKmsLatencyMs(100);
    let sampleMerchantId = '';
    let sampleBearer = '';
    try {
      for (const admin of admins) {
        const httpStart = performance.now();
        const res = await request(app.getHttpServer())
          .post(v1Route)
          .set('Authorization', admin.bearer)
          .set('Idempotency-Key', randomUUID())
          .send({ name: `Perf Shop ${admin.adminId}` })
          .expect(201);
        const httpDuration = performance.now() - httpStart;
        expect(httpDuration).toBeGreaterThanOrEqual(180);
        recordCreatedMerchant(res.body);
        sampleMerchantId = res.body.merchantId;
        sampleBearer = admin.bearer;
      }
    } finally {
      setKmsLatencyMs(0);
      txSpy.mockRestore();
    }

    expect(txDurationsMs.length).toBe(20);
    // KMS adds ~200ms (CreateKey + GetPublicKey at 100ms each) outside BEGIN...COMMIT;
    // the 7-table CTE + WAL fsync on Docker Postgres stays an order of magnitude below KMS RTT.
    const sortedTx = [...txDurationsMs].sort((a, b) => a - b);
    expect(sortedTx[Math.floor(sortedTx.length / 2)]).toBeLessThan(25);
    expect(percentile95(txDurationsMs)).toBeLessThan(40);

    // Warmup + measure 20 GET /v1/merchants/:id calls
    await request(app.getHttpServer())
      .get(`${v1Route}/${sampleMerchantId}`)
      .set('Authorization', sampleBearer)
      .expect(200);

    const getDurationsMs: number[] = [];
    for (let i = 0; i < 20; i += 1) {
      const start = performance.now();
      await request(app.getHttpServer())
        .get(`${v1Route}/${sampleMerchantId}`)
        .set('Authorization', sampleBearer)
        .expect(200);
      getDurationsMs.push(performance.now() - start);
    }
    expect(percentile95(getDurationsMs)).toBeLessThan(15);
  }, 30_000);

  it('publishes bearer security, Idempotency-Key, Location, and Retry-After on both /v1/merchants and /api/v1/merchants in OpenAPI', () => {
    const document = createOpenApiDocument(app);

    for (const base of [v1Route, apiRoute]) {
      const postOp = document.paths[base]?.post;
      expect(postOp).toBeDefined();
      expect(postOp?.security).toEqual([{ bearer: [] }]);
      expect(postOp?.parameters).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'Idempotency-Key',
            in: 'header',
            required: true,
          }),
        ]),
      );
      expect(postOp?.responses['201']).toHaveProperty('headers.Location');
      expect(postOp?.responses['409']).toHaveProperty('headers.Retry-After');
      expect(postOp?.responses['429']).toHaveProperty('headers.Retry-After');

      const getOp = document.paths[`${base}/{merchantId}`]?.get;
      expect(getOp).toBeDefined();
      expect(getOp?.security).toEqual([{ bearer: [] }]);
      expect(Object.keys(getOp?.responses ?? {})).toEqual(
        expect.arrayContaining(['200', '401', '403', '404']),
      );
    }

    expect(
      document.components?.schemas?.CreateMerchantAdminRequestDto,
    ).toBeUndefined();
    expect(
      document.components?.schemas?.CreateMerchantRequestDto,
    ).toMatchObject({
      required: ['name'],
      properties: {
        name: { minLength: 1, maxLength: 200 },
      },
    });
  });
});
