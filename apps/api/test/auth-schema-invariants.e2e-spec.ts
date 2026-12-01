import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';

/**
 * Proves the auth_session DB-level guarantees directly with raw SQL,
 * bypassing SqlAuthSessionStore/AuthService entirely — mirrors
 * legacy-python/tests/integration/auth/test_schema_invariants.py, which
 * proves `uq_session_parent`, `ck_one_subject` and
 * `ck_auth_session_revoked_reason_enum` hold with no application code
 * involved (migration 1732600000002, revoked_reason enum added in
 * 1732600000005).
 */
describe('Auth session schema invariants (e2e, raw SQL)', () => {
  let dataSource: DataSource;
  let merchantId: string;
  let adminId: string;
  let customerId: string | null = null;
  let challengeId: string | null = null;
  const sessionIdsNewestFirst: string[] = [];

  function id(prefix: string): string {
    return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  }

  function future(days: number): Date {
    return new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  }

  async function insertSession(values: {
    id: string;
    subjectKind: string;
    merchantAdminId?: string | null;
    customerId?: string | null;
    parentId?: string | null;
    revokedAt?: Date | null;
    revokedReason?: string | null;
  }): Promise<void> {
    await dataSource.query(
      `INSERT INTO auth_session
         (id, subject_kind, merchant_admin_id, customer_id, family_id,
          refresh_token_hash, parent_id, expires_at, revoked_at, revoked_reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        values.id,
        values.subjectKind,
        values.merchantAdminId ?? null,
        values.customerId ?? null,
        id('fam'),
        '0x' + randomUUID().replace(/-/g, '').padEnd(64, '0'),
        values.parentId ?? null,
        future(30),
        values.revokedAt ?? null,
        values.revokedReason ?? null,
      ],
    );
    sessionIdsNewestFirst.unshift(values.id);
  }

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      url: process.env.DATABASE_URL,
    });
    await dataSource.initialize();

    merchantId = id('mch');
    adminId = id('adm');
    await dataSource.query('INSERT INTO merchant (id, name) VALUES ($1, $2)', [
      merchantId,
      'Schema Invariants Merchant',
    ]);
    await dataSource.query(
      `INSERT INTO merchant_admin
         (id, merchant_id, email, email_normalized, password_hash, display_name)
       VALUES ($1, $2, $3, $3, $4, 'Owner')`,
      [
        adminId,
        merchantId,
        `owner-${randomUUID()}@shop.co.th`,
        '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$aaaa',
      ],
    );
  });

  afterAll(async () => {
    for (const sessionId of sessionIdsNewestFirst) {
      await dataSource.query('DELETE FROM auth_session WHERE id = $1', [
        sessionId,
      ]);
    }
    if (customerId) {
      await dataSource.query('DELETE FROM customer WHERE id = $1', [
        customerId,
      ]);
    }
    if (challengeId) {
      await dataSource.query('DELETE FROM otp_challenge WHERE id = $1', [
        challengeId,
      ]);
    }
    await dataSource.query('DELETE FROM merchant_admin WHERE id = $1', [
      adminId,
    ]);
    await dataSource.query('DELETE FROM merchant WHERE id = $1', [merchantId]);
    await dataSource.destroy();
  });

  it('rejects a second rotation of the same parent (uq_session_parent)', async () => {
    const parent = id('ses');
    const child = id('ses');
    const evilChild = id('ses');

    await insertSession({
      id: parent,
      subjectKind: 'MERCHANT_ADMIN',
      merchantAdminId: adminId,
    });
    await insertSession({
      id: child,
      subjectKind: 'MERCHANT_ADMIN',
      merchantAdminId: adminId,
      parentId: parent,
    });

    await expect(
      insertSession({
        id: evilChild,
        subjectKind: 'MERCHANT_ADMIN',
        merchantAdminId: adminId,
        parentId: parent,
      }),
    ).rejects.toThrow(/uq_session_parent/);
  });

  it('rejects a session owned by both a merchant admin and a customer (ck_one_subject)', async () => {
    challengeId = id('ch');
    const phone = '+66812345678';
    const now = new Date();
    await dataSource.query(
      `INSERT INTO otp_challenge
         (id, phone_e164, code_hash, pepper_ref, status, created_at, expires_at, verified_at)
       VALUES ($1, $2, $3, 'kms://otp-pepper/v1', 'VERIFIED', $4, $5, $4)`,
      [challengeId, phone, '0x' + 'f'.repeat(64), now, future(1)],
    );
    customerId = id('cus');
    await dataSource.query(
      `INSERT INTO customer (id, phone_e164, phone_verified_at, verified_challenge_id)
       VALUES ($1, $2, $3, $4)`,
      [customerId, phone, now, challengeId],
    );

    await expect(
      insertSession({
        id: id('ses'),
        subjectKind: 'MERCHANT_ADMIN',
        merchantAdminId: adminId,
        customerId,
      }),
    ).rejects.toThrow(/ck_one_subject/);
  });

  it('rejects a session owned by no one (ck_one_subject / ck_subject_matches)', async () => {
    await expect(
      insertSession({
        id: id('ses'),
        subjectKind: 'MERCHANT_ADMIN',
        merchantAdminId: null,
        customerId: null,
      }),
    ).rejects.toThrow();
  });

  it('rejects an unknown revoked_reason (ck_auth_session_revoked_reason_enum)', async () => {
    await expect(
      insertSession({
        id: id('ses'),
        subjectKind: 'MERCHANT_ADMIN',
        merchantAdminId: adminId,
        revokedAt: new Date(),
        revokedReason: 'REUSED',
      }),
    ).rejects.toThrow(/ck_auth_session_revoked_reason_enum/);
  });
});
