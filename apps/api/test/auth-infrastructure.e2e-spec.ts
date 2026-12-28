import { createHash, randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { DEFAULT_AUTH_ACCESS_TOKEN_TTL_SECONDS } from '@app/config';
import {
  AuthEventEntity,
  AuthSessionEntity,
  LoginAttemptEntity,
  LoginLockoutEntity,
  MerchantAdminEntity,
} from '@app/database';
import {
  AuthService,
  LoginContext,
} from '../src/auth/application/auth.service';
import {
  AccountLockedException,
  AuthUnavailableException,
  InvalidCredentialsException,
  RefreshTokenRevokedException,
  SessionCompromisedException,
} from '../src/auth/application/exceptions/auth.exceptions';
import { TokenSignerPort } from '../src/auth/application/ports/token-signer.port';
import { Subject } from '../src/auth/domain/subject';
import { hashHex } from '../src/auth/infrastructure/hash.util';
import { Argon2PasswordHasher } from '../src/auth/infrastructure/hashing/argon2-password-hasher';
import { SqlAdminAccountReader } from '../src/auth/infrastructure/sql-admin-account-reader';
import { SqlAuthSessionStore } from '../src/auth/infrastructure/sql-auth-session-store';
import {
  LOCKOUT_THRESHOLD,
  SqlLoginAttemptTracker,
} from '../src/auth/infrastructure/sql-login-attempt-tracker';

const PASSWORD = 'correct-horse-battery-staple';
const IP = Buffer.alloc(32, 1);

class FakeTokenSigner implements TokenSignerPort {
  async sign(subject: Subject, sessionId: string): Promise<string> {
    return `${subject.kind}:${subject.id}:${sessionId}`;
  }
}

function shortId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

describe('Auth infrastructure (e2e)', () => {
  let dataSource: DataSource;
  let hasher: Argon2PasswordHasher;
  let merchantId: string;
  let adminId: string;
  let identifierHash: string;
  const email = `owner-${randomUUID()}@shop.co.th`;

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      url: process.env.DATABASE_URL,
      entities: [
        MerchantAdminEntity,
        AuthSessionEntity,
        AuthEventEntity,
        LoginAttemptEntity,
        LoginLockoutEntity,
      ],
    });
    await dataSource.initialize();
    hasher = new Argon2PasswordHasher();

    merchantId = shortId('mch');
    adminId = shortId('adm');
    identifierHash = hashHex(createHash('sha256').update(email).digest());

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
    await dataSource.query(
      'DELETE FROM login_attempt WHERE identifier_hash = $1',
      [identifierHash],
    );
    await dataSource.query(
      'DELETE FROM login_lockout WHERE identifier_hash = $1',
      [identifierHash],
    );
    await dataSource.query('DELETE FROM merchant_admin WHERE id = $1', [
      adminId,
    ]);
    await dataSource.query('DELETE FROM merchant WHERE id = $1', [merchantId]);
    await dataSource.destroy();
  });

  function newSessionStore(): SqlAuthSessionStore {
    return new SqlAuthSessionStore(
      dataSource.getRepository(AuthSessionEntity),
      dataSource.getRepository(AuthEventEntity),
    );
  }

  function buildService(signer = new FakeTokenSigner()): AuthService {
    const accounts = new SqlAdminAccountReader(dataSource);
    const sessions = newSessionStore();
    return new AuthService(
      accounts,
      sessions,
      new SqlLoginAttemptTracker(
        dataSource.getRepository(LoginAttemptEntity),
        dataSource.getRepository(LoginLockoutEntity),
        accounts,
        sessions,
      ),
      hasher,
      signer,
      DEFAULT_AUTH_ACCESS_TOKEN_TTL_SECONDS,
    );
  }

  const ctx: LoginContext = { ipHash: IP };

  it('only produces and accepts argon2id hashes', async () => {
    const hashed = await hasher.hash(PASSWORD);
    expect(hashed.startsWith('$argon2id$')).toBe(true);
    expect(await hasher.verify(hashed, PASSWORD)).toBe(true);
    expect(await hasher.verify(hashed, 'wrong')).toBe(false);
    expect(await hasher.verify('not-a-real-hash', PASSWORD)).toBe(false);
  });

  it('logs in, rotates on refresh, and detects reuse against the real DB row', async () => {
    const service = buildService();
    const login = await service.login(email, PASSWORD, ctx);
    expect(login.subject.id).toBe(adminId);
    expect(login.merchantStatus).toBe('PENDING');

    const refreshed = await service.refresh(login.refreshToken, IP);
    expect(refreshed.refreshToken).not.toBe(login.refreshToken);

    await expect(
      service.refresh(login.refreshToken, IP),
    ).rejects.toBeInstanceOf(SessionCompromisedException);
    await expect(
      service.refresh(refreshed.refreshToken, IP),
    ).rejects.toBeInstanceOf(RefreshTokenRevokedException);
  });

  it('rejects a second rotation of the same parent at the DB constraint (uq_session_parent)', async () => {
    const service = buildService();
    const login = await service.login(email, PASSWORD, ctx);
    const store = newSessionStore();
    const current = await store.findByToken(login.refreshToken);
    if (!current) throw new Error('Expected stored session');

    await store.rotate(current, {
      nextSessionId: shortId('ses'),
      refreshToken: randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
      ipHash: IP,
    });

    await expect(
      store.rotate(current, {
        nextSessionId: shortId('ses'),
        refreshToken: randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
        ipHash: IP,
      }),
    ).rejects.toThrow();
  });

  it('resets completed failure counts on success and preserves the attempt records', async () => {
    const service = buildService();
    const resetContext: LoginContext = { ipHash: Buffer.alloc(32, 2) };
    const attempts = dataSource.getRepository(LoginAttemptEntity);
    const failed = { identifierHash, failureCode: 'BAD_CREDENTIALS' };
    const failuresBefore = await attempts.countBy(failed);

    for (let i = 0; i < LOCKOUT_THRESHOLD - 1; i += 1) {
      await expect(
        service.login(email, 'wrong-password', resetContext),
      ).rejects.toBeInstanceOf(InvalidCredentialsException);
    }
    await service.login(email, PASSWORD, resetContext);

    expect(await attempts.countBy(failed)).toBe(
      failuresBefore + LOCKOUT_THRESHOLD - 1,
    );
    expect(
      await attempts.countBy({ identifierHash, countsForLockout: true }),
    ).toBe(0);
    await expect(
      service.login(email, 'wrong-password', resetContext),
    ).rejects.toBeInstanceOf(InvalidCredentialsException);
    expect(
      await attempts.countBy({ identifierHash, countsForLockout: true }),
    ).toBe(1);
    await service.login(email, PASSWORD, resetContext);
  });

  it('keeps refresh token unused in PostgreSQL when signing fails and revokes family under 20 concurrent refreshes', async () => {
    const signer = new FakeTokenSigner();
    const service = buildService(signer);
    const refreshCtx: LoginContext = { ipHash: Buffer.alloc(32, 4) };
    const login = await service.login(email, PASSWORD, refreshCtx);

    const signSpy = jest
      .spyOn(signer, 'sign')
      .mockRejectedValueOnce(new Error('signer outage'));
    await expect(
      service.refresh(login.refreshToken, refreshCtx.ipHash),
    ).rejects.toBeInstanceOf(AuthUnavailableException);
    signSpy.mockRestore();

    const store = newSessionStore();
    const untouched = await store.findByToken(login.refreshToken);
    if (!untouched) throw new Error('Expected untouched session');
    expect(untouched.usedAt).toBeNull();
    expect(untouched.revokedAt).toBeNull();

    const outcomes = await Promise.allSettled(
      Array.from({ length: 20 }, () =>
        service.refresh(login.refreshToken, refreshCtx.ipHash),
      ),
    );
    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
    const rejected = outcomes.filter(
      (o): o is PromiseRejectedResult => o.status === 'rejected',
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(19);
    for (const r of rejected) {
      expect(r.reason).toBeInstanceOf(SessionCompromisedException);
    }

    const [{ live }] = await dataSource.query<Array<{ live: number }>>(
      'SELECT count(*)::int AS live FROM auth_session WHERE family_id = $1 AND revoked_at IS NULL',
      [untouched.familyId],
    );
    expect(live).toBe(0);
  });

  it('records LOGOUT auth_event with initiating session_id on single logout and revokeAllFor', async () => {
    const service = buildService();
    const logoutCtx: LoginContext = { ipHash: Buffer.alloc(32, 5) };
    const first = await service.login(email, PASSWORD, logoutCtx);
    const second = await service.login(email, PASSWORD, logoutCtx);
    const firstSessionId = first.accessToken.split(':').at(-1);
    const secondSessionId = second.accessToken.split(':').at(-1);
    if (!firstSessionId || !secondSessionId) {
      throw new Error('Expected session IDs');
    }

    await service.logout(firstSessionId, logoutCtx.ipHash);
    await service.logout(firstSessionId, logoutCtx.ipHash);
    await service.revokeAllFor(adminId, 'LOGOUT', false, {
      initiatingSessionId: secondSessionId,
      ipHash: logoutCtx.ipHash,
    });

    const events = await dataSource.query<
      Array<{ session_id: string; kind: string }>
    >(
      `SELECT session_id, kind
         FROM auth_event
        WHERE subject_id = $1 AND kind = 'LOGOUT' AND session_id IN ($2, $3)`,
      [adminId, firstSessionId, secondSessionId],
    );
    expect(events.map((e) => e.session_id).sort()).toEqual(
      [firstSessionId, secondSessionId].sort(),
    );
  });

  it('rejects an in-flight successful verification if failures lock the account during signing', async () => {
    const signer = new FakeTokenSigner();
    const service = buildService(signer);
    const lockContext: LoginContext = { ipHash: Buffer.alloc(32, 3) };
    const sessions = dataSource.getRepository(AuthSessionEntity);
    const events = dataSource.getRepository(AuthEventEntity);
    const accounts = dataSource.getRepository(MerchantAdminEntity);
    const sessionsBefore = await sessions.countBy({ merchantAdminId: adminId });
    const auditEvents = { subjectId: adminId, kind: 'LOGIN_OK' };
    const auditEventsBefore = await events.countBy(auditEvents);
    const accountBefore = await accounts.findOneByOrFail({ id: adminId });

    jest.spyOn(signer, 'sign').mockImplementationOnce(async () => {
      for (let i = 0; i < LOCKOUT_THRESHOLD; i += 1) {
        await expect(
          service.login(email, 'wrong-password', lockContext),
        ).rejects.toBeInstanceOf(InvalidCredentialsException);
      }
      return 'access-token';
    });

    await expect(
      service.login(email, PASSWORD, lockContext),
    ).rejects.toBeInstanceOf(AccountLockedException);
    expect(await sessions.countBy({ merchantAdminId: adminId })).toBe(
      sessionsBefore,
    );
    expect(await events.countBy(auditEvents)).toBe(auditEventsBefore);
    expect(
      (await accounts.findOneByOrFail({ id: adminId })).lastLoginAt,
    ).toEqual(accountBefore.lastLoginAt);
    expect(
      await dataSource.getRepository(LoginAttemptEntity).countBy({
        identifierHash,
        failureCode: 'ACCOUNT_LOCKED',
        countsForLockout: false,
      }),
    ).toBe(1);
  });
});
