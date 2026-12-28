import { createHash, randomBytes } from 'node:crypto';
import { ActorKind } from '../../common/domain/enums';
import { HashPrefix, recordId } from '../../common/hash.util';
import { normalizeEmail, Subject } from '../domain/subject';
import { LoginResult } from './dto/login-result.dto';
import { RefreshResult } from './dto/refresh-result.dto';
import { SessionSummary } from './dto/session-summary.dto';
import {
  AuthUnavailableException,
  EmailTakenException,
  InvalidAdminSessionException,
  InvalidCredentialsException,
  RefreshTokenExpiredException,
  RefreshTokenInvalidException,
  RefreshTokenRevokedException,
  SessionCompromisedException,
} from './exceptions/auth.exceptions';
import {
  AdminAccountReaderPort,
  PlatformAccount,
} from './ports/admin-account-reader.port';
import {
  AuthSessionStorePort,
  RevokeAllOptions,
} from './ports/auth-session-store.port';
import {
  CustomerSessionIssuerPort,
  IssueCustomerSessionInput,
  IssuedCustomerSession,
} from './ports/customer-session-issuer.port';
import { LoginAttemptTrackerPort } from './ports/login-attempt-tracker.port';
import { PasswordHasherPort } from './ports/password-hasher.port';
import { TokenSignerPort } from './ports/token-signer.port';
import { VerifiedToken } from './ports/token-verifier.port';

export const REFRESH_TTL_SECONDS = 60 * 60 * 24 * 30;

// A syntactically valid argon2id PHC string with no real credential behind it. `login` always
// runs `hasher.verify` against *some* hash, even when no account matches the email, so that the
// "no such email" and "wrong password" paths take the same time and the endpoint can't be used to
// enumerate registered emails. PasswordHasherPort.verify must never throw on a malformed hash.
const DUMMY_PASSWORD_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$AAAAAAAAAAAAAAAAAAAAAA$' +
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

/** 256 bits from a CSPRNG, url-safe. Never stored as presented; only its sha256 is stored. */
function newRefreshToken(): string {
  return randomBytes(32).toString('base64url');
}

export interface LoginContext {
  readonly ipHash: Buffer;
  readonly userAgentHash?: Buffer | null;
}

/**
 * Plain class, no Nest/TypeORM, ported from legacy-python's AuthService.
 * Wiring (which port implementations to inject) is the module's job.
 */
export class AuthService implements CustomerSessionIssuerPort {
  constructor(
    private readonly accounts: AdminAccountReaderPort,
    private readonly sessions: AuthSessionStorePort,
    private readonly attempts: LoginAttemptTrackerPort,
    private readonly hasher: PasswordHasherPort,
    private readonly signer: TokenSignerPort,
    private readonly accessTokenTtlSeconds: number,
  ) {}

  async register(
    input: { email: string; password: string; displayName: string },
    ctx: { ipHash: Buffer },
  ): Promise<{
    adminId: string;
    email: string;
    displayName: string;
    merchantId: null;
    createdAt: string;
  }> {
    const email = input.email.normalize('NFC').trim();
    const emailNormalized = normalizeEmail(input.email);
    const displayName = input.displayName.normalize('NFC').trim();

    let passwordHash: string;
    try {
      passwordHash = await this.hasher.hash(input.password);
    } catch (cause) {
      throw new AuthUnavailableException(cause);
    }

    const adminId = recordId(HashPrefix.ADMIN);
    const createdAt = new Date();
    const created = await this.accounts.registerAdmin({
      id: adminId,
      email,
      emailNormalized,
      passwordHash,
      displayName,
      createdAt,
      ipHash: ctx.ipHash,
    });
    if (!created) {
      throw new EmailTakenException();
    }

    return {
      adminId,
      email,
      displayName,
      merchantId: null,
      createdAt: createdAt.toISOString(),
    };
  }

  async login(
    email: string,
    password: string,
    ctx: LoginContext,
  ): Promise<LoginResult> {
    const emailNormalized = normalizeEmail(email);
    const { attempt, account, session, subject, accessToken } =
      await this.authenticate(
        emailNormalized,
        password,
        ctx,
        () => this.accounts.findByEmail(emailNormalized),
        (account) => ({
          kind: ActorKind.MERCHANT_ADMIN,
          id: account.id,
          merchantId: account.merchantId,
        }),
        REFRESH_TTL_SECONDS,
      );
    const { merchantStatus } = await this.attempts.completeSuccess({
      attempt,
      emailNormalized,
      account,
      session,
    });

    return {
      subject,
      merchantStatus,
      accessToken,
      refreshToken: session.refreshToken,
      expiresIn: this.accessTokenTtlSeconds,
    };
  }

  async loginPlatform(name: string, password: string, ctx: LoginContext) {
    const username = name.trim().toLowerCase();
    const { attempt, account, session, subject, accessToken } =
      await this.authenticate(
        'platform:' + username,
        password,
        ctx,
        () => this.accounts.findByUsername(username),
        (account) => ({
          kind: ActorKind.PLATFORM_ADMIN,
          id: account.id,
          merchantId: null,
        }),
        this.accessTokenTtlSeconds,
      );
    await this.attempts.completePlatformLogin({
      attempt,
      username,
      account,
      session,
    });
    return { subject, accessToken, expiresIn: this.accessTokenTtlSeconds };
  }

  private async authenticate<T extends PlatformAccount>(
    identifier: string,
    password: string,
    ctx: LoginContext,
    load: () => Promise<T | null>,
    buildSubject: (account: T) => Subject,
    sessionSeconds: number,
  ) {
    const attempt = await this.attempts.reserve({
      identifierHash: createHash('sha256').update(identifier).digest(),
      ipHash: ctx.ipHash,
    });
    const account = await load();
    const valid = await this.hasher.verify(
      account?.passwordHash ?? DUMMY_PASSWORD_HASH,
      password,
    );
    if (!account || !valid || account.disabledAt !== null) {
      await this.attempts.recordFailure(attempt);
      throw new InvalidCredentialsException();
    }
    const subject = buildSubject(account);
    const session = {
      sessionId: recordId(HashPrefix.SESSION),
      adminId: account.id,
      familyId: recordId(HashPrefix.FAMILY),
      refreshToken: newRefreshToken(),
      expiresAt: new Date(Date.now() + sessionSeconds * 1000),
      userAgentHash: ctx.userAgentHash ?? null,
      ipHash: ctx.ipHash,
    };
    try {
      const accessToken = await this.signer.sign(
        subject,
        session.sessionId,
        this.accessTokenTtlSeconds,
      );
      return { attempt, account, session, subject, accessToken };
    } catch (cause) {
      throw new AuthUnavailableException(cause);
    }
  }

  async issueCustomerSession(
    input: IssueCustomerSessionInput,
    transactionManager?: unknown,
  ): Promise<IssuedCustomerSession> {
    const enabled = await this.accounts.findEnabledCustomer(
      input.customerId,
      transactionManager,
    );
    if (!enabled) {
      throw new InvalidAdminSessionException();
    }

    const subject: Subject = {
      kind: ActorKind.CUSTOMER,
      id: input.customerId,
      merchantId: null,
    };
    const sessionId = recordId(HashPrefix.SESSION);
    const familyId = recordId(HashPrefix.FAMILY);
    const refreshToken = newRefreshToken();
    const expiresAt = new Date(Date.now() + REFRESH_TTL_SECONDS * 1000);

    let accessToken: string;
    try {
      accessToken = await this.signer.sign(
        subject,
        sessionId,
        this.accessTokenTtlSeconds,
      );
    } catch (cause) {
      throw new AuthUnavailableException(cause);
    }

    const created = await this.sessions.createCustomerSession(
      {
        sessionId,
        customerId: input.customerId,
        familyId,
        refreshToken,
        expiresAt,
        ipHash: input.ipHash,
        userAgentHash: input.userAgentHash ?? null,
      },
      transactionManager,
    );
    if (!created) {
      throw new InvalidAdminSessionException();
    }

    return {
      sessionId,
      subject,
      accessToken,
      refreshToken,
      expiresIn: this.accessTokenTtlSeconds,
    };
  }

  async refresh(
    presentedToken: string,
    ipHash: Buffer | null,
  ): Promise<RefreshResult> {
    const current = await this.sessions.findByToken(presentedToken);
    if (current === null) {
      throw new RefreshTokenInvalidException();
    }

    if (
      current.subjectKind === ActorKind.PLATFORM_ADMIN ||
      current.platformAdminId !== null
    ) {
      throw new RefreshTokenInvalidException();
    }

    const isCustomer =
      current.subjectKind === ActorKind.CUSTOMER && current.customerId !== null;
    const isMerchantAdmin =
      current.subjectKind === ActorKind.MERCHANT_ADMIN &&
      current.merchantAdminId !== null;
    if (!isCustomer && !isMerchantAdmin) {
      throw new RefreshTokenInvalidException();
    }

    const nextSessionId = recordId(HashPrefix.SESSION);
    const nextRefreshToken = newRefreshToken();
    const expiresAt = new Date(Date.now() + REFRESH_TTL_SECONDS * 1000);

    // Sign before touching DB so a Vault/KMS outage leaves the current refresh token valid.
    let preSignedSubject: Subject | null = null;
    let accessToken: string | null = null;
    if (
      current.usedAt === null &&
      current.revokedAt === null &&
      current.expiresAt.getTime() > Date.now()
    ) {
      if (isCustomer && current.customerId !== null) {
        const enabledCustomer = await this.accounts.findEnabledCustomer(
          current.customerId,
        );
        if (enabledCustomer !== null) {
          preSignedSubject = {
            kind: ActorKind.CUSTOMER,
            id: current.customerId,
            merchantId: null,
          };
        }
      } else if (current.merchantAdminId !== null) {
        const enabledAdmin = await this.accounts.findEnabledAdmin(
          current.merchantAdminId,
        );
        if (enabledAdmin !== null) {
          preSignedSubject = {
            kind: ActorKind.MERCHANT_ADMIN,
            id: current.merchantAdminId,
            merchantId: enabledAdmin.merchantId,
          };
        }
      }

      if (preSignedSubject !== null) {
        try {
          accessToken = await this.signer.sign(
            preSignedSubject,
            nextSessionId,
            this.accessTokenTtlSeconds,
          );
        } catch (cause) {
          throw new AuthUnavailableException(cause);
        }
      }
    }

    const txResult = await this.sessions.rotateOrReject({
      sessionId: current.id,
      nextSessionId,
      nextRefreshToken,
      expiresAt,
      ipHash,
    });

    switch (txResult.outcome) {
      case 'compromised':
        throw new SessionCompromisedException(
          txResult.familyId,
          txResult.revokedCount,
        );
      case 'revoked':
        throw new RefreshTokenRevokedException();
      case 'expired':
        throw new RefreshTokenExpiredException();
      case 'rotated': {
        const subject: Subject =
          txResult.subjectKind === ActorKind.CUSTOMER
            ? {
                kind: ActorKind.CUSTOMER,
                id: txResult.subjectId,
                merchantId: null,
              }
            : {
                kind: ActorKind.MERCHANT_ADMIN,
                id: txResult.subjectId,
                merchantId: txResult.merchantId,
              };
        if (
          accessToken === null ||
          preSignedSubject === null ||
          preSignedSubject.kind !== subject.kind ||
          preSignedSubject.id !== subject.id ||
          (preSignedSubject.merchantId ?? null) !== (subject.merchantId ?? null)
        ) {
          try {
            accessToken = await this.signer.sign(
              subject,
              nextSessionId,
              this.accessTokenTtlSeconds,
            );
          } catch (cause) {
            throw new AuthUnavailableException(cause);
          }
        }
        return {
          subject,
          accessToken,
          refreshToken: nextRefreshToken,
          expiresIn: this.accessTokenTtlSeconds,
        };
      }
    }
  }

  async logout(sessionId: string, ipHash: Buffer | null = null): Promise<void> {
    await this.sessions.revoke(sessionId, 'LOGOUT', ipHash);
  }

  async revokeAllFor(
    subject: Subject,
    reason = 'LOGOUT',
    options?: RevokeAllOptions,
  ): Promise<number> {
    if (options?.callerIdentity) {
      await this.sessions.requireLiveSession(options.callerIdentity);
    }
    return this.sessions.revokeAllForSubject(subject, reason, options);
  }

  async listSessions(
    subject: Subject,
    currentSessionId: string,
    callerIdentity?: VerifiedToken,
  ): Promise<readonly SessionSummary[]> {
    await this.sessions.requireLiveSession(
      callerIdentity ?? {
        subject,
        sessionId: currentSessionId,
      },
    );
    const live = await this.sessions.listLiveForSubject(subject);
    return live.map((s) => ({
      sessionId: s.id,
      current: s.id === currentSessionId,
      createdAt: s.createdAt.toISOString(),
      expiresAt: s.expiresAt.toISOString(),
    }));
  }
}
