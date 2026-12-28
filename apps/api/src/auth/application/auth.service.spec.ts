import {
  AccountLockedException,
  AuthUnavailableException,
  EmailTakenException,
  InvalidAdminSessionException,
  InvalidCredentialsException,
  LoginRateLimitedException,
  MerchantRequiredException,
  RefreshTokenExpiredException,
  RefreshTokenInvalidException,
  RefreshTokenRevokedException,
  SessionCompromisedException,
} from './exceptions/auth.exceptions';
import { AuthService, LoginContext } from './auth.service';
import {
  AdminAccount,
  AdminAccountReaderPort,
  EnabledAdmin,
  EnabledCustomer,
  RegisterAdminRecord,
} from './ports/admin-account-reader.port';
import {
  AuthSessionStorePort,
  CreateCustomerSessionInput,
  CreateSessionInput,
  RevokeAllOptions,
  RotateOrRejectInput,
  RotateSessionOutcome,
} from './ports/auth-session-store.port';
import {
  LoginAttempt,
  LoginAttemptTrackerPort,
  SuccessfulLogin,
} from './ports/login-attempt-tracker.port';
import { PasswordHasherPort } from './ports/password-hasher.port';
import { TokenSignerPort } from './ports/token-signer.port';
import { VerifiedToken } from './ports/token-verifier.port';
import { Subject } from '../domain/subject';
import { StoredSession } from './dto/stored-session.dto';

const PASSWORD = 'correct-horse-battery-staple';
const IP = Buffer.alloc(32, 1);
const ACCESS_TOKEN_TTL_SECONDS = 3_600;

interface FakeCustomerRecord {
  readonly id: string;
  disabledAt: Date | null;
  status: 'PENDING_WALLET' | 'ACTIVE' | 'SUSPENDED' | 'CLOSED';
}

class FakeAdminAccountReader implements AdminAccountReaderPort {
  readonly accounts = new Map<string, AdminAccount>();
  readonly customers = new Map<string, FakeCustomerRecord>();
  readonly disabledIds = new Set<string>();
  readonly registered: RegisterAdminRecord[] = [];
  readonly touched: string[] = [];
  async findByUsername() {
    return null;
  }
  findByEmailCalls = 0;

  async findByEmail(emailNormalized: string): Promise<AdminAccount | null> {
    this.findByEmailCalls += 1;
    return this.accounts.get(emailNormalized) ?? null;
  }

  async findEnabledAdmin(adminId: string): Promise<EnabledAdmin | null> {
    if (this.disabledIds.has(adminId)) return null;
    const found = [...this.accounts.values()].find(
      (account) => account.id === adminId && account.disabledAt === null,
    );
    if (!found) return null;
    return { id: found.id, merchantId: found.merchantId };
  }

  async findEnabledCustomer(
    customerId: string,
  ): Promise<EnabledCustomer | null> {
    const customer = this.customers.get(customerId);
    if (
      !customer ||
      customer.disabledAt !== null ||
      customer.status === 'SUSPENDED' ||
      customer.status === 'CLOSED'
    ) {
      return null;
    }
    return { id: customer.id };
  }

  async registerAdmin(input: RegisterAdminRecord): Promise<boolean> {
    if (this.accounts.has(input.emailNormalized)) {
      return false;
    }
    this.registered.push(input);
    this.accounts.set(input.emailNormalized, {
      id: input.id,
      merchantId: null,
      passwordHash: input.passwordHash,
      disabledAt: null,
      merchantStatus: null,
    });
    return true;
  }

  async touchLastLogin(adminId: string): Promise<void> {
    this.touched.push(adminId);
  }
}

class FakeAuthSessionStore implements AuthSessionStorePort {
  readonly sessions = new Map<string, StoredSession>();
  readonly tokenToId = new Map<string, string>();
  readonly revokedFamilies: string[] = [];
  readonly revokedCalls: Array<{
    sessionId: string;
    reason: string;
    ipHash: Buffer | null;
  }> = [];
  readonly revokedAllCalls: Array<{
    subject: Subject;
    reason: string;
    options?: RevokeAllOptions;
  }> = [];
  rotateOrRejectCalls = 0;

  constructor(private readonly accounts: FakeAdminAccountReader) {}

  async create(input: CreateSessionInput): Promise<void> {
    const session: StoredSession = {
      id: input.sessionId,
      subjectKind: 'MERCHANT_ADMIN',
      merchantAdminId: input.adminId,
      customerId: null,
      platformAdminId: null,
      familyId: input.familyId,
      createdAt: new Date(),
      expiresAt: input.expiresAt,
      usedAt: null,
      revokedAt: null,
    };
    this.sessions.set(session.id, session);
    this.tokenToId.set(input.refreshToken, session.id);
  }

  async createCustomerSession(
    input: CreateCustomerSessionInput,
  ): Promise<boolean> {
    const enabled = await this.accounts.findEnabledCustomer(input.customerId);
    if (!enabled) {
      return false;
    }
    const session: StoredSession = {
      id: input.sessionId,
      subjectKind: 'CUSTOMER',
      merchantAdminId: null,
      customerId: input.customerId,
      platformAdminId: null,
      familyId: input.familyId,
      createdAt: new Date(),
      expiresAt: input.expiresAt,
      usedAt: null,
      revokedAt: null,
    };
    this.sessions.set(session.id, session);
    this.tokenToId.set(input.refreshToken, session.id);
    return true;
  }

  async findByToken(refreshToken: string): Promise<StoredSession | null> {
    const id = this.tokenToId.get(refreshToken);
    return id !== undefined ? this.sessions.get(id) ?? null : null;
  }

  async requireLiveSession(identity: VerifiedToken): Promise<void> {
    const current = this.sessions.get(identity.sessionId);
    if (
      !current ||
      current.revokedAt !== null ||
      current.expiresAt.getTime() <= Date.now()
    ) {
      throw new InvalidAdminSessionException();
    }
    if (identity.subject.kind === 'MERCHANT_ADMIN') {
      if (current.merchantAdminId !== identity.subject.id) {
        throw new InvalidAdminSessionException();
      }
      const enabled = await this.accounts.findEnabledAdmin(identity.subject.id);
      if (enabled === null) {
        throw new InvalidAdminSessionException();
      }
      const tokenMerchantId = identity.subject.merchantId ?? null;
      if (tokenMerchantId !== null && enabled.merchantId !== tokenMerchantId) {
        throw new InvalidAdminSessionException();
      }
      return;
    }
    if (identity.subject.kind === 'CUSTOMER') {
      if (current.customerId !== identity.subject.id) {
        throw new InvalidAdminSessionException();
      }
      const enabled = await this.accounts.findEnabledCustomer(
        identity.subject.id,
      );
      if (enabled === null) {
        throw new InvalidAdminSessionException();
      }
      return;
    }
    if (identity.subject.kind === 'PLATFORM_ADMIN') {
      if (current.platformAdminId !== identity.subject.id) {
        throw new InvalidAdminSessionException();
      }
      return;
    }
    throw new InvalidAdminSessionException();
  }

  async rotateOrReject(
    input: RotateOrRejectInput,
  ): Promise<RotateSessionOutcome> {
    this.rotateOrRejectCalls += 1;
    const current = this.sessions.get(input.sessionId);
    if (!current) {
      return { outcome: 'revoked' };
    }
    if (current.usedAt !== null) {
      const revokedCount = await this.revokeFamily(current.familyId);
      return {
        outcome: 'compromised',
        familyId: current.familyId,
        revokedCount,
      };
    }
    if (current.revokedAt !== null) {
      return { outcome: 'revoked' };
    }
    if (current.expiresAt.getTime() <= Date.now()) {
      return { outcome: 'expired' };
    }

    if (current.subjectKind === 'CUSTOMER' && current.customerId !== null) {
      const enabled = await this.accounts.findEnabledCustomer(
        current.customerId,
      );
      if (enabled === null) {
        await this.revokeAllForSubject(
          { kind: 'CUSTOMER', id: current.customerId, merchantId: null },
          'ADMIN_REVOKED',
        );
        return { outcome: 'revoked' };
      }

      const now = new Date();
      this.sessions.set(current.id, {
        ...current,
        usedAt: now,
        revokedAt: now,
      });
      const next: StoredSession = {
        id: input.nextSessionId,
        subjectKind: 'CUSTOMER',
        merchantAdminId: null,
        customerId: current.customerId,
        platformAdminId: null,
        familyId: current.familyId,
        createdAt: now,
        expiresAt: input.expiresAt,
        usedAt: null,
        revokedAt: null,
      };
      this.sessions.set(next.id, next);
      this.tokenToId.set(input.nextRefreshToken, next.id);
      return {
        outcome: 'rotated',
        subjectKind: 'CUSTOMER',
        subjectId: current.customerId,
        merchantId: null,
      };
    }

    if (!current.merchantAdminId) {
      return { outcome: 'revoked' };
    }

    const enabled = await this.accounts.findEnabledAdmin(
      current.merchantAdminId,
    );
    if (enabled === null) {
      await this.revokeAllForSubject(
        {
          kind: 'MERCHANT_ADMIN',
          id: current.merchantAdminId,
          merchantId: null,
        },
        'ADMIN_REVOKED',
      );
      return { outcome: 'revoked' };
    }

    const now = new Date();
    this.sessions.set(current.id, {
      ...current,
      usedAt: now,
      revokedAt: now,
    });
    const next: StoredSession = {
      id: input.nextSessionId,
      subjectKind: current.subjectKind,
      merchantAdminId: current.merchantAdminId,
      customerId: null,
      platformAdminId: null,
      familyId: current.familyId,
      createdAt: now,
      expiresAt: input.expiresAt,
      usedAt: null,
      revokedAt: null,
    };
    this.sessions.set(next.id, next);
    this.tokenToId.set(input.nextRefreshToken, next.id);
    return {
      outcome: 'rotated',
      subjectKind: 'MERCHANT_ADMIN',
      subjectId: current.merchantAdminId,
      merchantId: enabled.merchantId,
    };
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

  async revoke(
    sessionId: string,
    reason: string,
    ipHash: Buffer | null = null,
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session || session.revokedAt !== null) return;
    this.sessions.set(sessionId, { ...session, revokedAt: new Date() });
    this.revokedCalls.push({ sessionId, reason, ipHash });
  }

  async revokeAllForSubject(
    subject: Subject,
    reason: string,
    options?: RevokeAllOptions,
  ): Promise<number> {
    let count = 0;
    for (const [id, session] of this.sessions) {
      const matches =
        (subject.kind === 'MERCHANT_ADMIN' &&
          session.merchantAdminId === subject.id) ||
        (subject.kind === 'CUSTOMER' && session.customerId === subject.id) ||
        (subject.kind === 'PLATFORM_ADMIN' &&
          session.platformAdminId === subject.id);
      if (matches && session.revokedAt === null) {
        this.sessions.set(id, { ...session, revokedAt: new Date() });
        count += 1;
      }
    }
    this.revokedAllCalls.push({ subject, reason, options });
    return count;
  }

  async listLiveForSubject(
    subject: Subject,
  ): Promise<readonly StoredSession[]> {
    const now = Date.now();
    return [...this.sessions.values()].filter((s) => {
      const matches =
        (subject.kind === 'MERCHANT_ADMIN' &&
          s.merchantAdminId === subject.id) ||
        (subject.kind === 'CUSTOMER' && s.customerId === subject.id) ||
        (subject.kind === 'PLATFORM_ADMIN' && s.platformAdminId === subject.id);
      return matches && s.revokedAt === null && s.expiresAt.getTime() > now;
    });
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
  const sessions = new FakeAuthSessionStore(accounts);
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

  it('registers an admin with merchantId null, hashes before DB write, and rejects duplicate normalized email', async () => {
    const { service, accounts, hasher } = buildService();
    const callOrder: string[] = [];
    jest.spyOn(hasher, 'hash').mockImplementation(async (plain) => {
      callOrder.push('hash');
      return `hashed:${plain}`;
    });
    const origRegister = accounts.registerAdmin.bind(accounts);
    jest.spyOn(accounts, 'registerAdmin').mockImplementation(async (input) => {
      callOrder.push('db');
      return origRegister(input);
    });

    const created = await service.register(
      {
        email: '  NewOwner@Shop.CO.TH  ',
        password: PASSWORD,
        displayName: '  เจ้าของร้านใหม่  ',
      },
      { ipHash: IP },
    );

    expect(callOrder).toEqual(['hash', 'db']);
    expect(created).toEqual({
      adminId: expect.stringMatching(/^adm_/),
      email: 'NewOwner@Shop.CO.TH',
      displayName: 'เจ้าของร้านใหม่',
      merchantId: null,
      createdAt: expect.any(String),
    });
    expect(accounts.registered[0]?.emailNormalized).toBe('newowner@shop.co.th');

    await expect(
      service.register(
        {
          email: 'newowner@shop.co.th',
          password: PASSWORD,
          displayName: 'ซ้ำ',
        },
        { ipHash: IP },
      ),
    ).rejects.toBeInstanceOf(EmailTakenException);
  });

  it('maps password hasher failures during register to AuthUnavailableException without touching DB', async () => {
    const { service, accounts, hasher } = buildService();
    jest.spyOn(hasher, 'hash').mockRejectedValue(new Error('argon2 failure'));

    await expect(
      service.register(
        { email: 'fail@shop.co.th', password: PASSWORD, displayName: 'Owner' },
        { ipHash: IP },
      ),
    ).rejects.toBeInstanceOf(AuthUnavailableException);
    expect(accounts.registered).toHaveLength(0);
  });

  it('allows pre-merchant login and refresh with merchantId null and picks up merchantId once bound', async () => {
    const { service, accounts } = buildService();
    const registered = await service.register(
      { email: 'pre@shop.co.th', password: PASSWORD, displayName: 'Pre Shop' },
      { ipHash: IP },
    );

    const login = await service.login('pre@shop.co.th', PASSWORD, CTX);
    expect(login.subject).toEqual({
      kind: 'MERCHANT_ADMIN',
      id: registered.adminId,
      merchantId: null,
    });
    expect(login.merchantStatus).toBeNull();

    const firstRefresh = await service.refresh(login.refreshToken, IP);
    expect(firstRefresh.subject.merchantId).toBeNull();

    accounts.accounts.set('pre@shop.co.th', {
      id: registered.adminId,
      merchantId: 'mch_bound_1',
      passwordHash: `hashed:${PASSWORD}`,
      disabledAt: null,
      merchantStatus: 'PENDING',
    });

    const boundRefresh = await service.refresh(firstRefresh.refreshToken, IP);
    expect(boundRefresh.subject.merchantId).toBe('mch_bound_1');
  });

  it('constructs MerchantRequiredException with default and custom messages', () => {
    expect(new MerchantRequiredException().message).toBe(
      'ต้องสร้างร้านค้าก่อนใช้งานคำสั่งนี้',
    );
    expect(new MerchantRequiredException('custom').message).toBe('custom');
  });

  it('signs before rotating so a signing outage leaves the refresh token valid for retry', async () => {
    const { service, accounts, sessions, signer } = buildService();
    seedAdmin(accounts);

    const login = await service.login('owner@shop.co.th', PASSWORD, CTX);
    const signSpy = jest
      .spyOn(signer, 'sign')
      .mockRejectedValueOnce(new Error('vault transit unreachable'));

    await expect(
      service.refresh(login.refreshToken, IP),
    ).rejects.toBeInstanceOf(AuthUnavailableException);
    expect(sessions.rotateOrRejectCalls).toBe(0);

    const stored = await sessions.findByToken(login.refreshToken);
    expect(stored?.usedAt).toBeNull();
    expect(stored?.revokedAt).toBeNull();

    signSpy.mockRestore();
    const retried = await service.refresh(login.refreshToken, IP);
    expect(retried.subject.id).toBe('adm_1');
    expect(retried.refreshToken).not.toBe(login.refreshToken);
    expect(sessions.rotateOrRejectCalls).toBe(1);
  });

  it('re-signs once if merchantId changes concurrently between pre-read and rotation', async () => {
    const { service, accounts, sessions, signer } = buildService();
    const reg = await service.register(
      { email: 'race@shop.co.th', password: PASSWORD, displayName: 'Race' },
      { ipHash: IP },
    );
    const login = await service.login('race@shop.co.th', PASSWORD, CTX);

    const origRotate = sessions.rotateOrReject.bind(sessions);
    jest
      .spyOn(sessions, 'rotateOrReject')
      .mockImplementationOnce(async (input) => {
        accounts.accounts.set('race@shop.co.th', {
          id: reg.adminId,
          merchantId: 'mch_raced',
          passwordHash: `hashed:${PASSWORD}`,
          disabledAt: null,
          merchantStatus: 'PENDING',
        });
        return origRotate(input);
      });
    const signSpy = jest.spyOn(signer, 'sign');

    const refreshed = await service.refresh(login.refreshToken, IP);
    expect(refreshed.subject.merchantId).toBe('mch_raced');
    expect(signSpy).toHaveBeenCalledTimes(2);
    expect(signSpy).toHaveBeenLastCalledWith(
      { kind: 'MERCHANT_ADMIN', id: reg.adminId, merchantId: 'mch_raced' },
      expect.any(String),
      ACCESS_TOKEN_TTL_SECONDS,
    );
  });

  it('maps unknown and expired refresh tokens to their domain exceptions', async () => {
    const { service, accounts, sessions } = buildService();
    seedAdmin(accounts);

    await expect(
      service.refresh('missing-refresh-token', IP),
    ).rejects.toBeInstanceOf(RefreshTokenInvalidException);

    const login = await service.login('owner@shop.co.th', PASSWORD, CTX);
    const current = await sessions.findByToken(login.refreshToken);
    if (!current) throw new Error('Expected stored session');
    sessions.sessions.set(current.id, {
      ...current,
      expiresAt: new Date(Date.now() - 1_000),
    });

    await expect(
      service.refresh(login.refreshToken, IP),
    ).rejects.toBeInstanceOf(RefreshTokenExpiredException);
  });

  it('propagates LOGOUT reason, initiating sessionId, and ipHash on logout and revokeAllFor, and rejects revoked/disabled callers on listSessions and revokeAllFor', async () => {
    const { service, accounts, sessions } = buildService();
    seedAdmin(accounts);

    const first = await service.login('owner@shop.co.th', PASSWORD, CTX);
    const second = await service.login('owner@shop.co.th', PASSWORD, CTX);
    const firstSessionId = first.accessToken.split(':').at(-1);
    const secondSessionId = second.accessToken.split(':').at(-1);
    if (!firstSessionId || !secondSessionId) {
      throw new Error('Expected session IDs');
    }

    await service.logout(firstSessionId, IP);
    await service.logout(firstSessionId, IP);
    expect(sessions.revokedCalls).toEqual([
      { sessionId: firstSessionId, reason: 'LOGOUT', ipHash: IP },
    ]);

    await expect(
      service.listSessions(first.subject, firstSessionId),
    ).rejects.toBeInstanceOf(InvalidAdminSessionException);

    const listed = await service.listSessions(second.subject, secondSessionId);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.sessionId).toBe(secondSessionId);

    const secondIdentity: VerifiedToken = {
      subject: second.subject,
      sessionId: secondSessionId,
    };
    const count = await service.revokeAllFor(second.subject, 'LOGOUT', {
      initiatingSessionId: secondSessionId,
      ipHash: IP,
      callerIdentity: secondIdentity,
    });
    expect(count).toBe(1);
    expect(sessions.revokedAllCalls).toEqual([
      {
        subject: second.subject,
        reason: 'LOGOUT',
        options: {
          initiatingSessionId: secondSessionId,
          ipHash: IP,
          callerIdentity: secondIdentity,
        },
      },
    ]);

    await expect(
      service.revokeAllFor(second.subject, 'LOGOUT', {
        initiatingSessionId: secondSessionId,
        ipHash: IP,
        callerIdentity: secondIdentity,
      }),
    ).rejects.toBeInstanceOf(InvalidAdminSessionException);
  });

  it('issues, refreshes, lists, and revokes CUSTOMER sessions in isolation from other subjects', async () => {
    const { service, accounts, sessions, signer } = buildService();
    accounts.customers.set('cus_1', {
      id: 'cus_1',
      disabledAt: null,
      status: 'ACTIVE',
    });
    accounts.customers.set('cus_2', {
      id: 'cus_2',
      disabledAt: null,
      status: 'PENDING_WALLET',
    });

    const signSpy = jest
      .spyOn(signer, 'sign')
      .mockRejectedValueOnce(new Error('signer outage'));
    await expect(
      service.issueCustomerSession({ customerId: 'cus_1', ipHash: IP }),
    ).rejects.toBeInstanceOf(AuthUnavailableException);
    expect(sessions.sessions.size).toBe(0);
    signSpy.mockRestore();

    const phone = await service.issueCustomerSession({
      customerId: 'cus_1',
      ipHash: IP,
    });
    const laptop = await service.issueCustomerSession({
      customerId: 'cus_1',
      ipHash: IP,
    });
    const other = await service.issueCustomerSession({
      customerId: 'cus_2',
      ipHash: IP,
    });

    expect(phone.subject).toEqual({
      kind: 'CUSTOMER',
      id: 'cus_1',
      merchantId: null,
    });
    expect(phone.accessToken).toBe(`CUSTOMER:cus_1:${phone.sessionId}`);
    expect(phone.expiresIn).toBe(ACCESS_TOKEN_TTL_SECONDS);

    const listedCus1 = await service.listSessions(
      phone.subject,
      phone.sessionId,
    );
    expect(listedCus1.map((s) => s.sessionId).sort()).toEqual(
      [phone.sessionId, laptop.sessionId].sort(),
    );

    const rotated = await service.refresh(phone.refreshToken, IP);
    expect(rotated.subject).toEqual({
      kind: 'CUSTOMER',
      id: 'cus_1',
      merchantId: null,
    });
    expect(rotated.refreshToken).not.toBe(phone.refreshToken);

    await expect(
      service.refresh(phone.refreshToken, IP),
    ).rejects.toBeInstanceOf(SessionCompromisedException);
    await expect(
      service.refresh(rotated.refreshToken, IP),
    ).rejects.toBeInstanceOf(RefreshTokenRevokedException);

    const laptopRotated = await service.refresh(laptop.refreshToken, IP);
    const laptopSessionId = laptopRotated.accessToken.split(':').at(-1);
    if (!laptopSessionId) throw new Error('Expected laptop session ID');

    const revokedCount = await service.revokeAllFor(
      laptopRotated.subject,
      'LOGOUT',
      {
        initiatingSessionId: laptopSessionId,
        ipHash: IP,
        callerIdentity: {
          subject: laptopRotated.subject,
          sessionId: laptopSessionId,
        },
      },
    );
    expect(revokedCount).toBe(1);

    const otherRotated = await service.refresh(other.refreshToken, IP);
    expect(otherRotated.subject.id).toBe('cus_2');
  });

  it('rejects issueCustomerSession and refresh when customer is missing, disabled, SUSPENDED, or CLOSED', async () => {
    const { service, accounts, sessions } = buildService();

    await expect(
      service.issueCustomerSession({ customerId: 'cus_missing', ipHash: IP }),
    ).rejects.toBeInstanceOf(InvalidAdminSessionException);

    accounts.customers.set('cus_suspended', {
      id: 'cus_suspended',
      disabledAt: null,
      status: 'ACTIVE',
    });
    const activeSession = await service.issueCustomerSession({
      customerId: 'cus_suspended',
      ipHash: IP,
    });

    accounts.customers.set('cus_suspended', {
      id: 'cus_suspended',
      disabledAt: null,
      status: 'SUSPENDED',
    });
    await expect(
      service.issueCustomerSession({ customerId: 'cus_suspended', ipHash: IP }),
    ).rejects.toBeInstanceOf(InvalidAdminSessionException);
    await expect(
      service.refresh(activeSession.refreshToken, IP),
    ).rejects.toBeInstanceOf(RefreshTokenRevokedException);

    accounts.customers.set('cus_closed', {
      id: 'cus_closed',
      disabledAt: null,
      status: 'ACTIVE',
    });
    const closedSession = await service.issueCustomerSession({
      customerId: 'cus_closed',
      ipHash: IP,
    });
    accounts.customers.set('cus_closed', {
      id: 'cus_closed',
      disabledAt: null,
      status: 'CLOSED',
    });
    await expect(
      service.refresh(closedSession.refreshToken, IP),
    ).rejects.toBeInstanceOf(RefreshTokenRevokedException);

    accounts.customers.set('cus_disabled', {
      id: 'cus_disabled',
      disabledAt: null,
      status: 'ACTIVE',
    });
    const disabledSession = await service.issueCustomerSession({
      customerId: 'cus_disabled',
      ipHash: IP,
    });
    accounts.customers.set('cus_disabled', {
      id: 'cus_disabled',
      disabledAt: new Date(),
      status: 'ACTIVE',
    });
    await expect(
      service.refresh(disabledSession.refreshToken, IP),
    ).rejects.toBeInstanceOf(RefreshTokenRevokedException);

    accounts.customers.set('cus_race', {
      id: 'cus_race',
      disabledAt: null,
      status: 'ACTIVE',
    });
    jest.spyOn(sessions, 'createCustomerSession').mockResolvedValueOnce(false);
    await expect(
      service.issueCustomerSession({ customerId: 'cus_race', ipHash: IP }),
    ).rejects.toBeInstanceOf(InvalidAdminSessionException);
  });

  it('rejects PLATFORM_ADMIN refresh attempts with RefreshTokenInvalidException without signing or rotating', async () => {
    const { service, sessions, signer } = buildService();
    const platformSession: StoredSession = {
      id: 'ses_plat_1',
      subjectKind: 'PLATFORM_ADMIN',
      merchantAdminId: null,
      customerId: null,
      platformAdminId: 'plat_1',
      familyId: 'fam_plat_1',
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 3_600_000),
      usedAt: null,
      revokedAt: null,
    };
    sessions.sessions.set(platformSession.id, platformSession);
    sessions.tokenToId.set('plat-refresh-token', platformSession.id);
    const signSpy = jest.spyOn(signer, 'sign');

    await expect(
      service.refresh('plat-refresh-token', IP),
    ).rejects.toBeInstanceOf(RefreshTokenInvalidException);
    expect(signSpy).not.toHaveBeenCalled();
    expect(sessions.rotateOrRejectCalls).toBe(0);
  });
});
