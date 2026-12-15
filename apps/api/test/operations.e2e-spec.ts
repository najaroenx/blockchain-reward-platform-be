import { createHash, randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import {
  TOKEN_SIGNER,
  TokenSignerPort,
} from '../src/auth/application/ports/token-signer.port';

const route = '/v1/operations';
const alias = '/api/v1/operations';
const tokenTtlSeconds = 900;
const id = (prefix: string) => prefix + '_' + randomUUID();
const hash = (value: string) =>
  '0x' + createHash('sha256').update(value).digest('hex');

describe('Operation history (PostgreSQL e2e)', () => {
  let app: INestApplication;
  let db: DataSource;
  let signer: TokenSignerPort;
  const merchantId = id('mch');
  const foreignMerchantId = id('mch');
  const customerId = id('cus');
  const challengeId = id('ch');
  const customerSession = id('ses');
  const owner = { id: id('adm'), session: id('ses') };
  const peer = { id: id('adm'), session: id('ses') };
  const outsider = { id: id('adm'), session: id('ses') };
  const ownerEmail = owner.id + '@example.test';
  const merchantScope = 'merchant:' + merchantId;
  const foreignScope = 'merchant:' + foreignMerchantId;
  const ids: string[] = [];
  let ownerToken: string;
  let peerToken: string;
  let outsiderToken: string;
  let customerToken: string;

  async function seedAdministrator(
    admin: typeof owner,
    memberOf: string,
  ): Promise<string> {
    const email = admin.id + '@example.test';
    await db.query(
      `INSERT INTO merchant_admin
       (id, merchant_id, email, email_normalized, display_name, password_hash)
       VALUES ($1, $2, $3, $3, 'Operation test admin', '$argon2id$fixture')`,
      [admin.id, memberOf, email],
    );
    await db.query(
      `INSERT INTO auth_session
       (id, subject_kind, merchant_admin_id, family_id, refresh_token_hash, expires_at)
       VALUES ($1, 'MERCHANT_ADMIN', $2, $1, $3, now() + interval '1 hour')`,
      [admin.session, admin.id, hash(admin.session)],
    );

    // The refresh token signer can omit the merchant claim. Ownership comes from the session.
    return signer.sign(
      { kind: 'MERCHANT_ADMIN', id: admin.id },
      admin.session,
      tokenTtlSeconds,
    );
  }

  async function seedOperation({
    scope = merchantScope,
    kind = 'POINT_TRANSFER',
    operationId = id('op'),
    subjectId = null,
    createdAt = '2030-01-01T00:00:00.123456Z',
  }: {
    scope?: string;
    kind?: string;
    operationId?: string;
    subjectId?: string | null;
    createdAt?: string;
  } = {}): Promise<string> {
    await db.query(
      `INSERT INTO operation (id, actor_scope, kind, subject_id, created_at, payload)
       VALUES ($1, $2, $3, $4, $5, '{"privateFixture":"must not be exposed"}')`,
      [operationId, scope, kind, subjectId, createdAt],
    );
    ids.push(operationId);
    return operationId;
  }

  function get(token: string, operationId?: string) {
    return request(app.getHttpServer())
      .get(operationId ? route + '/' + operationId : route)
      .set('Authorization', 'Bearer ' + token);
  }

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = module.createNestApplication();
    await app.init();
    db = app.get(DataSource);
    signer = app.get<TokenSignerPort>(TOKEN_SIGNER);

    await db.query(
      "INSERT INTO merchant (id, name) VALUES ($1, 'Operation Owner'), ($2, 'Other Merchant')",
      [merchantId, foreignMerchantId],
    );
    ownerToken = await seedAdministrator(owner, merchantId);
    peerToken = await seedAdministrator(peer, merchantId);
    outsiderToken = await seedAdministrator(outsider, foreignMerchantId);

    const phone =
      '+668' + String(parseInt(randomUUID().slice(0, 6), 16)).padStart(8, '0');
    await db.query(
      `INSERT INTO otp_challenge
       (id, phone_e164, code_hash, pepper_ref, status, expires_at, verified_at)
       VALUES ($1, $2, $3, 'kms://otp-pepper/v1', 'VERIFIED', now() + interval '1 hour', now())`,
      [challengeId, phone, hash(challengeId)],
    );
    await db.query(
      `INSERT INTO customer (id, phone_e164, phone_verified_at, verified_challenge_id)
       VALUES ($1, $2, now(), $3)`,
      [customerId, phone, challengeId],
    );
    await db.query(
      `INSERT INTO auth_session
       (id, subject_kind, customer_id, family_id, refresh_token_hash, expires_at)
       VALUES ($1, 'CUSTOMER', $2, $1, $3, now() + interval '1 hour')`,
      [customerSession, customerId, hash(customerSession)],
    );
    customerToken = await signer.sign(
      { kind: 'CUSTOMER', id: customerId },
      customerSession,
      tokenTtlSeconds,
    );
  });

  afterEach(async () => {
    await db?.query('DELETE FROM operation WHERE id = ANY($1::text[])', [
      ids.splice(0),
    ]);
  });

  afterAll(async () => {
    try {
      await db?.query('DELETE FROM auth_session WHERE id = ANY($1::text[])', [
        [owner.session, peer.session, outsider.session, customerSession],
      ]);
      await db?.query('DELETE FROM merchant_admin WHERE id = ANY($1::text[])', [
        [owner.id, peer.id, outsider.id],
      ]);
      await db?.query('DELETE FROM merchant WHERE id = ANY($1::text[])', [
        [merchantId, foreignMerchantId],
      ]);
      await db?.query('DELETE FROM customer WHERE id = $1', [customerId]);
      await db?.query('DELETE FROM otp_challenge WHERE id = $1', [challengeId]);
    } finally {
      await app?.close();
    }
  });

  it('pauses list and detail reads on both routes with OPERATIONS_READ_ENABLED=false', async () => {
    const operation = await seedOperation();
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      OPERATIONS_READ_ENABLED: 'false',
    });
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .compile()
      .finally(() => env.restore());
    const paused = module.createNestApplication({ logger: false });

    try {
      await paused.init();
      for (const path of [route, alias]) {
        for (const endpoint of [path, path + '/' + operation]) {
          const response = await request(paused.getHttpServer())
            .get(endpoint)
            .set('Authorization', 'Bearer ' + ownerToken)
            .expect(503);
          expect(response.body.error.code).toBe('OPERATIONS_UNAVAILABLE');
        }
      }
      await get(ownerToken, operation).expect(200);
    } finally {
      await paused.close();
    }
  });

  it('only exposes owned operations to verified live sessions', async () => {
    const operation = await seedOperation();
    const other = await seedOperation({ scope: foreignScope });
    const customer = await seedOperation({ scope: 'customer:' + customerId });
    const system = await seedOperation({ scope: 'system:test' });

    await request(app.getHttpServer()).get(route).expect(401);
    await get('not-a-valid-token', operation).expect(401);
    const mismatched = await signer.sign(
      { kind: 'MERCHANT_ADMIN', id: owner.id },
      outsider.session,
      tokenTtlSeconds,
    );
    await get(mismatched, operation).expect(401);

    await get(ownerToken, operation).expect(200);
    await request(app.getHttpServer())
      .get(alias + '/' + operation)
      .set('Authorization', 'Bearer ' + ownerToken)
      .expect(200);
    await get(peerToken, operation).expect(200);
    await get(customerToken, customer).expect(200);
    await get(customerToken, operation).expect(404);
    await get(ownerToken, customer).expect(404);
    await get(ownerToken, system).expect(404);

    const foreign = await get(ownerToken, other)
      .set('If-None-Match', '*')
      .expect(404);
    const missing = await get(ownerToken, id('op')).expect(404);
    expect(foreign.body.error.code).toBe('OPERATION_NOT_FOUND');
    expect(foreign.body.error.message).toBe(missing.body.error.message);

    const page = await get(ownerToken).expect(200);
    expect(page.body.items.map(({ operationId }) => operationId)).toEqual([
      operation,
    ]);
  });

  it('exposes legacy anonymous provisioning only to the original administrator of that merchant', async () => {
    const scope = 'anon:' + hash(ownerEmail).slice(2);
    const operation = await seedOperation({
      scope,
      kind: 'MERCHANT_PROVISION',
      subjectId: merchantId,
    });
    const wrongMerchant = await seedOperation({
      scope,
      kind: 'MERCHANT_PROVISION',
      subjectId: foreignMerchantId,
    });
    const wrongKind = await seedOperation({ scope, subjectId: merchantId });
    await get(ownerToken, operation).expect(200);
    await get(peerToken, operation).expect(404);
    await get(outsiderToken, operation).expect(404);
    await get(ownerToken, wrongMerchant).expect(404);
    await get(ownerToken, wrongKind).expect(404);
    const page = await get(ownerToken).expect(200);
    expect(page.body.items.map(({ operationId }) => operationId)).toEqual([
      operation,
    ]);
  });

  it('refuses a revoked session even when its token and conditional header are valid', async () => {
    const operation = await seedOperation({ scope: foreignScope });
    const initial = await get(outsiderToken, operation).expect(200);
    await db.query(
      "UPDATE auth_session SET revoked_at = now(), revoked_reason = 'LOGOUT' WHERE id = $1",
      [outsider.session],
    );
    try {
      await get(outsiderToken, operation)
        .set('If-None-Match', initial.headers.etag)
        .expect(401);
      await get(outsiderToken).expect(401);
    } finally {
      await db.query(
        'UPDATE auth_session SET revoked_at = NULL, revoked_reason = NULL WHERE id = $1',
        [outsider.session],
      );
    }
  });

  it('returns ordered steps and reorg history without leaking prepared transaction data', async () => {
    const operation = await seedOperation();
    const txHash = hash('tx-' + operation);
    await db.query(
      "INSERT INTO operation_step (id, operation_id, step_index, name) VALUES ($1,$3,2,'second'), ($2,$3,1,'first')",
      [id('st'), id('st'), operation],
    );
    const initial = await get(ownerToken, operation).expect(200);
    expect(initial.headers['cache-control']).toBe('private, no-cache');
    expect(initial.headers.vary).toContain('Authorization');
    expect(initial.headers['retry-after']).toBe('2');
    expect(initial.body.eventSeq).toBe(1);
    expect(initial.body.events[0]).toMatchObject({
      seq: 1,
      fromStatus: null,
      toStatus: 'PENDING',
    });
    expect(initial.body.steps.map(({ index }) => index)).toEqual([1, 2]);
    expect(initial.text).not.toContain('privateFixture');

    await db.query(
      "UPDATE operation_step SET raw_tx = decode('0123','hex'), tx_hash = $2, nonce = 7 WHERE operation_id = $1 AND step_index = 1",
      [operation, txHash],
    );
    const unchanged = await get(ownerToken, operation)
      .set('If-None-Match', 'W/' + initial.headers.etag + ', "older"')
      .expect(304);
    expect(unchanged.text).toBe('');
    expect(unchanged.headers['retry-after']).toBe('2');

    await db.transaction(async (manager) => {
      await manager.query(
        "UPDATE operation_step SET status = 'SUBMITTED', submitted_at = now() WHERE operation_id = $1 AND step_index = 1",
        [operation],
      );
      await manager.query(
        "UPDATE operation SET status = 'SUBMITTED' WHERE id = $1",
        [operation],
      );
    });
    const submitted = await get(ownerToken, operation)
      .set('If-None-Match', initial.headers.etag)
      .expect(200);
    expect(submitted.body.steps[0]).toMatchObject({
      status: 'SUBMITTED',
      txHash,
      nonce: 7,
    });
    expect(submitted.headers['retry-after']).toBe('5');

    await db.query(
      "UPDATE operation_step SET status = 'CONFIRMED', confirmed_at = now() WHERE operation_id = $1 AND step_index = 1",
      [operation],
    );
    const partial = await get(ownerToken, operation)
      .set('If-None-Match', submitted.headers.etag)
      .expect(200);
    expect(partial.body.eventSeq).toBe(2);
    expect(partial.body.steps[0].status).toBe('CONFIRMED');

    for (const status of ['CONFIRMED', 'ORPHANED']) {
      await db.query('UPDATE operation SET status = $2 WHERE id = $1', [
        operation,
        status,
      ]);
    }
    const orphaned = await get(ownerToken, operation)
      .set('If-None-Match', partial.headers.etag)
      .expect(200);
    expect(orphaned.headers['retry-after']).toBe('10');
    const orphanedPage = await get(ownerToken)
      .query({ status: 'ORPHANED' })
      .expect(200);
    expect(
      orphanedPage.body.items.map(({ operationId }) => operationId),
    ).toEqual([operation]);
    const confirmedPage = await get(ownerToken)
      .query({ status: 'CONFIRMED' })
      .expect(200);
    expect(confirmedPage.body.items).toEqual([]);
    expect(
      orphaned.body.events.map(({ seq, toStatus }) => [seq, toStatus]),
    ).toEqual([
      [1, 'PENDING'],
      [2, 'SUBMITTED'],
      [3, 'CONFIRMED'],
      [4, 'ORPHANED'],
    ]);

    for (const status of ['SUBMITTED', 'CONFIRMED', 'FINALIZED']) {
      await db.query('UPDATE operation SET status = $2 WHERE id = $1', [
        operation,
        status,
      ]);
    }
    const finalized = await get(ownerToken, operation).expect(200);
    expect(finalized.body).toMatchObject({
      terminal: true,
      status: 'FINALIZED',
      eventSeq: 7,
    });
    expect(finalized.body.finalizedAt).toBeTruthy();
    expect(finalized.headers['retry-after']).toBeUndefined();
  });

  it('lists stable pages across exact timestamp ties and microseconds, with filters', async () => {
    const prefix = id('op');
    const older = await seedOperation({ operationId: prefix + 'a' });
    const newer = await seedOperation({ operationId: prefix + 'z' });
    const latest = await seedOperation({
      operationId: prefix + 'm',
      createdAt: '2030-01-01T00:00:00.123999Z',
    });
    await seedOperation({
      scope: foreignScope,
      createdAt: '2030-01-01T00:00:00.123999Z',
    });
    const unrelated = await seedOperation({ kind: 'COUPON_ISSUE' });

    const first = await get(ownerToken)
      .query({ limit: 2, kind: 'POINT_TRANSFER', status: 'PENDING' })
      .expect(200);
    expect(first.body.items.map(({ operationId }) => operationId)).toEqual([
      latest,
      newer,
    ]);
    const second = await get(ownerToken)
      .query({
        limit: 2,
        kind: 'POINT_TRANSFER',
        status: 'PENDING',
        cursor: first.body.nextCursor,
      })
      .expect(200);
    expect(second.body.items.map(({ operationId }) => operationId)).toEqual([
      older,
    ]);
    expect(second.body.nextCursor).toBeNull();

    const otherKind = await get(ownerToken)
      .query({ kind: 'COUPON_ISSUE' })
      .expect(200);
    expect(otherKind.body.items.map(({ operationId }) => operationId)).toEqual([
      unrelated,
    ]);

    for (const query of [
      { status: 'BOGUS' },
      { kind: 'BOGUS' },
      { limit: 0 },
      { cursor: '!!' },
      {
        cursor: Buffer.from(
          JSON.stringify(['0000-01-01T00:00:00.000000Z', 'op_fixture']),
        ).toString('base64url'),
      },
    ]) {
      await get(ownerToken).query(query).expect(400);
    }
  });

  it('publishes the authenticated routes and conditional response in OpenAPI', () => {
    const doc = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().addBearerAuth().build(),
    );
    expect(doc.paths[route].get.security).toEqual([{ bearer: [] }]);
    expect(doc.paths[route + '/{operationId}'].get.responses).toHaveProperty(
      '304',
    );
  });
});
