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
import { AuthSessionStorePort } from './ports/auth-session-store.port';
import { LoginAttemptTrackerPort } from './ports/login-attempt-tracker.port';
import { PasswordHasherPort } from './ports/password-hasher.port';
import { TokenSignerPort } from './ports/token-signer.port';

export const REFRESH_TTL_SECONDS = 60 * 60 * 24 * 30;

// A syntactically valid argon2id PHC string with no real credential behind it. `login` always
// runs `hasher.verify` against *some* hash, even when no account matches the email, so that the
// "no such email" and "wrong password" paths take the same time and the endpoint can't be used to
// enumerate registered emails. PasswordHasherPort.verify must never throw on a malformed hash.
const DUMMY_PASSWORD_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$AAAAAAAAAAAAAAAAAAAAAA$' +
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

/** 256 bits from a CSPRNG, url-safe. Never stored as presented — only its sha256. */
function newRefreshToken(): string {
  return randomBytes(32).toString('base64url');
}

export interface LoginContext {
  readonly ipHash: Buffer;
  readonly userAgentHash?: Buffer | null;
}

/**
 * Plain class, no Nest/TypeORM — ported from legacy-python's AuthService.
 * Wiring (which port implementations to inject) is the module's job.
 */
export class AuthService {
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

  async refresh(
    presentedToken: string,
    ipHash: Buffer | null,
  ): Promise<RefreshResult> {
    const current = await this.sessions.findByToken(presentedToken);
    if (current === null) {
      throw new RefreshTokenInvalidException();
    }

    // Presented a second time: only possible if someone else now holds this token too.
    // Revoking the whole family, not just this request, is the point — see migration
    // 0005_feat03_revoke_reason's `uq_session_parent` index, which is what actually enforces
    // the "rotates into exactly one child" half of this guarantee. The revocation must commit
    // even though this method also throws: the repository/use-case boundary that runs this must
    // commit inside its own transaction before the exception propagates out, not let it roll back.
    if (current.usedAt !== null) {
      const revokedCount = await this.sessions.revokeFamily(
        current.familyId,
        'REUSE_DETECTED',
      );
      throw new SessionCompromisedException(current.familyId, revokedCount);
    }

    if (current.revokedAt !== null) {
      throw new RefreshTokenRevokedException();
    }
    if (current.expiresAt.getTime() <= Date.now()) {
      throw new RefreshTokenExpiredException();
    }

    const adminId = current.merchantAdminId;
    if (adminId === null) {
      throw new Error(
        'invariant violated: merchant_admin session with no merchantAdminId',
      );
    }

    // FEAT-03 T14: a disabled account keeps no live session. `login` already refuses it, but
    // a refresh token issued before the account was disabled would otherwise keep minting
    // access tokens for up to REFRESH_TTL_SECONDS. Revoke every session of the account, not
    // only this family, so its other devices stop too. Same commit requirement as the reuse
    // branch above.
    const enabledAdmin = await this.accounts.findEnabledAdmin(adminId);
    if (enabledAdmin === null) {
      await this.sessions.revokeAllForAdmin(adminId, 'ADMIN_REVOKED');
      throw new RefreshTokenRevokedException();
    }

    const nextSessionId = recordId(HashPrefix.SESSION);
    const nextRefreshToken = newRefreshToken();
    const expiresAt = new Date(Date.now() + REFRESH_TTL_SECONDS * 1000);

    await this.sessions.rotate(current, {
      nextSessionId,
      refreshToken: nextRefreshToken,
      expiresAt,
      ipHash,
    });

    const subject: Subject = {
      kind: ActorKind.MERCHANT_ADMIN,
      id: adminId,
      merchantId: enabledAdmin.merchantId,
    };
    const accessToken = await this.signer.sign(
      subject,
      nextSessionId,
      this.accessTokenTtlSeconds,
    );
    return {
      subject,
      accessToken,
      refreshToken: nextRefreshToken,
      expiresIn: this.accessTokenTtlSeconds,
    };
  }

  async logout(sessionId: string): Promise<void> {
    await this.sessions.revoke(sessionId, 'LOGOUT');
  }

  async revokeAllFor(
    adminId: string,
    reason = 'ADMIN_REVOKED',
    platform = false,
  ): Promise<number> {
    return this.sessions.revokeAllForAdmin(adminId, reason, platform);
  }

  async listSessions(
    adminId: string,
    currentSessionId: string,
    platform = false,
  ): Promise<readonly SessionSummary[]> {
    const live = await this.sessions.listLiveForAdmin(adminId, platform);
    return live.map((s) => ({
      sessionId: s.id,
      current: s.id === currentSessionId,
      createdAt: s.createdAt.toISOString(),
      expiresAt: s.expiresAt.toISOString(),
    }));
  }
}
