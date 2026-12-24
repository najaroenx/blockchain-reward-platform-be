import {
  AccountLockedException,
  AuthUnavailableException,
  InvalidCredentialsException,
  LoginRateLimitedException,
  RefreshTokenRevokedException,
  SessionCompromisedException,
} from './exceptions/auth.exceptions';
import { AuthService, LoginContext } from './auth.service';
import {
  AdminAccount,
  AdminAccountReaderPort,
} from './ports/admin-account-reader.port';
import {
  AuthSessionStorePort,
  CreateSessionInput,
  RotateSessionInput,
} from './ports/auth-session-store.port';
import {
  LoginAttempt,
  LoginAttemptTrackerPort,
  SuccessfulLogin,
} from './ports/login-attempt-tracker.port';
import { PasswordHasherPort } from './ports/password-hasher.port';
import { TokenSignerPort } from './ports/token-signer.port';
import { Subject } from '../domain/subject';
import { StoredSession } from './dto/stored-session.dto';

const PASSWORD = 'correct-horse-battery-staple';
const IP = Buffer.alloc(32, 1);
const ACCESS_TOKEN_TTL_SECONDS = 3_600;

class FakeAdminAccountReader implements AdminAccountReaderPort {
  readonly accounts = new Map<string, AdminAccount>();
  readonly disabledIds = new Set<string>();
  readonly touched: string[] = [];
  async findByUsername() {
    return null;
  }
  findByEmailCalls = 0;

  async findByEmail(emailNormalized: string): Promise<AdminAccount | null> {
    this.findByEmailCalls += 1;
    return this.accounts.get(emailNormalized) ?? null;
  }

  async findEnabledMerchantId(adminId: string): Promise<string | null> {
    if (this.disabledIds.has(adminId)) return null;
    return (
      [...this.accounts.values()].find((account) => account.id === adminId)
        ?.merchantId ?? null
    );
  }

  async touchLastLogin(adminId: string): Promise<void> {
    this.touched.push(adminId);
  }
}

class FakeAuthSessionStore implements AuthSessionStorePort {
  readonly sessions = new Map<string, StoredSession>();
  readonly tokenToId = new Map<string, string>();
  readonly revokedFamilies: string[] = [];
  readonly revokedAllFor: string[] = [];

  async create(input: CreateSessionInput): Promise<void> {
    const session: StoredSession = {
      id: input.sessionId,
      subjectKind: 'MERCHANT_ADMIN',
      merchantAdminId: input.adminId,
      familyId: input.familyId,
      createdAt: new Date(),
      expiresAt: input.expiresAt,
      usedAt: null,
      revokedAt: null,
    };
    this.sessions.set(session.id, session);
    this.tokenToId.set(input.refreshToken, session.id);
  }

  async findByToken(refreshToken: string): Promise<StoredSession | null> {
    const id = this.tokenToId.get(refreshToken);
    return id !== undefined ? this.sessions.get(id) ?? null : null;
  }

  async rotate(
    current: StoredSession,
    input: RotateSessionInput,
  ): Promise<void> {
    this.sessions.set(current.id, {
      ...current,
      usedAt: new Date(),
      revokedAt: new Date(),
    });
    const next: StoredSession = {
      id: input.nextSessionId,
      subjectKind: current.subjectKind,
      merchantAdminId: current.merchantAdminId,
      familyId: current.familyId,
      createdAt: new Date(),
      expiresAt: input.expiresAt,
      usedAt: null,
      revokedAt: null,
    };
    this.sessions.set(next.id, next);
    this.tokenToId.set(input.refreshToken, next.id);
  }

  async revokeFamily(familyId: string): Promise<number> {
    let count = 0;
    for (const [id, session] of this.sessions) {
      if (session.familyId === familyId && session.revokedAt === null) {
        this.sessions.set(id, { ...session, revokedAt: new Date() });
        count += 1;
      }
    }
    this.revokedFamilies.push(familyId);
    return count;
  }

  async revoke(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session || session.revokedAt !== null) return;
    this.sessions.set(sessionId, { ...session, revokedAt: new Date() });
  }

  async revokeAllForAdmin(adminId: string): Promise<number> {
    let count = 0;
    for (const [id, session] of this.sessions) {
      if (session.merchantAdminId === adminId && session.revokedAt === null) {
        this.sessions.set(id, { ...session, revokedAt: new Date() });
        count += 1;
      }
    }
    this.revokedAllFor.push(adminId);
    return count;
  }

  async listLiveForAdmin(adminId: string): Promise<readonly StoredSession[]> {
    const now = Date.now();
    return [...this.sessions.values()].filter(
      (s) =>
        s.merchantAdminId === adminId &&
        s.revokedAt === null &&
        s.expiresAt.getTime() > now,
    );
  }
}

class FakeLoginAttemptTracker implements LoginAttemptTrackerPort {
  async completePlatformLogin() {
    throw new Error('Unexpected platform login');
  }
  locked = false;
  failures = 0;
  successes = 0;

  constructor(
    private readonly sessions: FakeAuthSessionStore,
    private readonly accounts: FakeAdminAccountReader,
  ) {}

  async reserve(input: { identifierHash: Buffer }): Promise<LoginAttempt> {
    if (this.locked) {
      throw new AccountLockedException(900);
    }
    return { id: 'la_test', identifierHash: input.identifierHash };
  }

  async recordFailure(): Promise<void> {
    this.failures += 1;
  }

  async completeSuccess(input: SuccessfulLogin) {
    await this.sessions.create(input.session);
    await this.accounts.touchLastLogin(input.account.id);
    this.successes += 1;
    return { merchantStatus: input.account.merchantStatus };
  }
}

class FakePasswordHasher implements PasswordHasherPort {
  async hash(plain: string): Promise<string> {
    return `hashed:${plain}`;
  }

  async verify(hashed: string, plain: string): Promise<boolean> {
    return hashed === `hashed:${plain}`;
  }
}

class FakeTokenSigner implements TokenSignerPort {
  async sign(subject: Subject, sessionId: string): Promise<string> {
    return `${subject.kind}:${subject.id}:${sessionId}`;
  }
}

function buildService() {
  const accounts = new FakeAdminAccountReader();
  const sessions = new FakeAuthSessionStore();
  const attempts = new FakeLoginAttemptTracker(sessions, accounts);
  const hasher = new FakePasswordHasher();
  const signer = new FakeTokenSigner();
  const service = new AuthService(
    accounts,
    sessions,
    attempts,
    hasher,
    signer,
    ACCESS_TOKEN_TTL_SECONDS,
  );
  return { service, accounts, sessions, attempts, hasher, signer };
}

function seedAdmin(accounts: FakeAdminAccountReader): void {
  accounts.accounts.set('owner@shop.co.th', {
    id: 'adm_1',
    merchantId: 'mch_1',
    passwordHash: `hashed:${PASSWORD}`,
    disabledAt: null,
    merchantStatus: 'PENDING',
  });
}

const CTX: LoginContext = { ipHash: IP };

describe('AuthService', () => {
  it('login issues tokens and creates a session', async () => {
    const { service, accounts } = buildService();
    seedAdmin(accounts);

    const result = await service.login('owner@shop.co.th', PASSWORD, CTX);

    expect(result.subject.id).toBe('adm_1');
    expect(result.merchantStatus).toBe('PENDING');
    expect(result.accessToken.startsWith('MERCHANT_ADMIN:adm_1:')).toBe(true);
  });

  it('uses the same configured access-token lifetime for signing and responses on login and refresh', async () => {
    const { service, accounts, signer } = buildService();
    seedAdmin(accounts);
    const sign = jest.spyOn(signer, 'sign');

    const login = await service.login('owner@shop.co.th', PASSWORD, CTX);
    const refresh = await service.refresh(login.refreshToken, IP);

    expect(login.expiresIn).toBe(ACCESS_TOKEN_TTL_SECONDS);
    expect(refresh.expiresIn).toBe(ACCESS_TOKEN_TTL_SECONDS);
    expect(refresh.subject.merchantId).toBe('mch_1');
    expect(sign).toHaveBeenNthCalledWith(
      1,
      login.subject,
      expect.any(String),
      ACCESS_TOKEN_TTL_SECONDS,
    );
    expect(sign).toHaveBeenNthCalledWith(
      2,
      refresh.subject,
      expect.any(String),
      ACCESS_TOKEN_TTL_SECONDS,
    );
  });

  it('does not create a session or record a success if signing fails', async () => {
    const { service, accounts, sessions, attempts, signer } = buildService();
    seedAdmin(accounts);
    jest.spyOn(signer, 'sign').mockRejectedValue(new Error('signer offline'));

    await expect(
      service.login('owner@shop.co.th', PASSWORD, CTX),
    ).rejects.toBeInstanceOf(AuthUnavailableException);

    expect(sessions.sessions.size).toBe(0);
    expect(attempts.successes).toBe(0);
    expect(accounts.touched).toEqual([]);
  });

  it('does not issue tokens when completion reports a lock', async () => {
    const { service, accounts, sessions, attempts } = buildService();
    seedAdmin(accounts);
    const locked = new AccountLockedException(71);
    jest.spyOn(attempts, 'completeSuccess').mockRejectedValue(locked);

    await expect(service.login('owner@shop.co.th', PASSWORD, CTX)).rejects.toBe(
      locked,
    );
    expect(sessions.sessions.size).toBe(0);
    expect(accounts.touched).toEqual([]);
  });

  it('unknown email and wrong password raise the same error', async () => {
    const { service, accounts } = buildService();
    seedAdmin(accounts);

    await expect(
      service.login('nobody@shop.co.th', 'whatever', CTX),
    ).rejects.toBeInstanceOf(InvalidCredentialsException);
    await expect(
      service.login('owner@shop.co.th', 'wrong-password', CTX),
    ).rejects.toBeInstanceOf(InvalidCredentialsException);
  });

  it('checks the lockout before touching credentials at all', async () => {
    const { service, accounts, attempts } = buildService();
    seedAdmin(accounts);
    attempts.locked = true;

    await expect(
      service.login('owner@shop.co.th', PASSWORD, CTX),
    ).rejects.toBeInstanceOf(AccountLockedException);
    expect(accounts.findByEmailCalls).toBe(0);
  });

  it('rejects requests above the admission limit before password verification', async () => {
    const { service, accounts, attempts, hasher } = buildService();
    const limited = new LoginRateLimitedException(32);
    jest.spyOn(attempts, 'reserve').mockRejectedValue(limited);
    const verify = jest.spyOn(hasher, 'verify');

    await expect(service.login('owner@shop.co.th', PASSWORD, CTX)).rejects.toBe(
      limited,
    );
    expect(accounts.findByEmailCalls).toBe(0);
    expect(verify).not.toHaveBeenCalled();
  });

  it('replaying a used refresh token revokes the whole family', async () => {
    const { service, accounts } = buildService();
    seedAdmin(accounts);

    const loginResult = await service.login('owner@shop.co.th', PASSWORD, CTX);
    const refreshed = await service.refresh(loginResult.refreshToken, IP);

    await expect(
      service.refresh(loginResult.refreshToken, IP),
    ).rejects.toBeInstanceOf(SessionCompromisedException);
    // The whole family is gone, including the child that was issued moments ago.
    await expect(
      service.refresh(refreshed.refreshToken, IP),
    ).rejects.toBeInstanceOf(RefreshTokenRevokedException);
  });

  it('logout revokes only that session', async () => {
    const { service, accounts } = buildService();
    seedAdmin(accounts);

    const loginResult = await service.login('owner@shop.co.th', PASSWORD, CTX);
    const sessionId = loginResult.accessToken.split(':').at(-1);
    if (!sessionId) throw new Error('Missing fixture session ID');

    await service.logout(sessionId);

    await expect(
      service.refresh(loginResult.refreshToken, IP),
    ).rejects.toBeInstanceOf(RefreshTokenRevokedException);
  });

  it('refreshing a disabled account revokes every one of its sessions', async () => {
    const { service, accounts } = buildService();
    seedAdmin(accounts);

    const phone = await service.login('owner@shop.co.th', PASSWORD, CTX);
    const laptop = await service.login('owner@shop.co.th', PASSWORD, CTX);
    accounts.disabledIds.add('adm_1');

    await expect(
      service.refresh(phone.refreshToken, IP),
    ).rejects.toBeInstanceOf(RefreshTokenRevokedException);
    await expect(
      service.refresh(laptop.refreshToken, IP),
    ).rejects.toBeInstanceOf(RefreshTokenRevokedException);
  });
});
