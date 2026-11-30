import { createHash, randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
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

  function buildService(): AuthService {
    return new AuthService(
      new SqlAdminAccountReader(dataSource),
      newSessionStore(),
      new SqlLoginAttemptTracker(
        dataSource.getRepository(LoginAttemptEntity),
        dataSource.getRepository(LoginLockoutEntity),
      ),
      hasher,
      new FakeTokenSigner(),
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
    expect(current).not.toBeNull();

    await store.rotate(current!, {
      nextSessionId: shortId('ses'),
      refreshToken: randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
      ipHash: IP,
    });

    await expect(
      store.rotate(current!, {
        nextSessionId: shortId('ses'),
        refreshToken: randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
        ipHash: IP,
      }),
    ).rejects.toThrow();
  });

  it(`locks the account after ${LOCKOUT_THRESHOLD} failures within the window`, async () => {
    const service = buildService();
    for (let i = 0; i < LOCKOUT_THRESHOLD; i += 1) {
      await expect(
        service.login(email, 'wrong-password', ctx),
      ).rejects.toBeInstanceOf(InvalidCredentialsException);
    }
    await expect(service.login(email, PASSWORD, ctx)).rejects.toBeInstanceOf(
      AccountLockedException,
    );
  });
});
