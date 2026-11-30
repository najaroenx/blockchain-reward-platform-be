import {
  AccountLockedException,
  InvalidCredentialsException,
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
import { LoginAttemptTrackerPort } from './ports/login-attempt-tracker.port';
import { PasswordHasherPort } from './ports/password-hasher.port';
import { TokenSignerPort } from './ports/token-signer.port';
import { Subject } from '../domain/subject';
import { StoredSession } from './dto/stored-session.dto';

const PASSWORD = 'correct-horse-battery-staple';
const IP = Buffer.alloc(32, 1);

class FakeAdminAccountReader implements AdminAccountReaderPort {
  readonly accounts = new Map<string, AdminAccount>();
  readonly disabledIds = new Set<string>();
  readonly touched: string[] = [];
  findByEmailCalls = 0;

  async findByEmail(emailNormalized: string): Promise<AdminAccount | null> {
    this.findByEmailCalls += 1;
    return this.accounts.get(emailNormalized) ?? null;
  }

  async isDisabled(adminId: string): Promise<boolean> {
    return this.disabledIds.has(adminId);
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

  async revokeFamily(familyId: string, _reason: string): Promise<number> {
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

  async revoke(sessionId: string, _reason: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session || session.revokedAt !== null) return;
    this.sessions.set(sessionId, { ...session, revokedAt: new Date() });
  }

  async revokeAllForAdmin(adminId: string, _reason: string): Promise<number> {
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
  locked = false;
  failures = 0;
  successes = 0;

  async isLocked(): Promise<boolean> {
    return this.locked;
  }

  async recordFailure(): Promise<void> {
    this.failures += 1;
  }

  async recordSuccess(): Promise<void> {
    this.successes += 1;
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
  const attempts = new FakeLoginAttemptTracker();
  const hasher = new FakePasswordHasher();
  const signer = new FakeTokenSigner();
  const service = new AuthService(accounts, sessions, attempts, hasher, signer);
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
    const sessionId = loginResult.accessToken.split(':').at(-1)!;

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
