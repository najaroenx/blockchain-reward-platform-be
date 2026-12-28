import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigService } from '@app/config';
import {
  AuthEventEntity,
  AuthSessionEntity,
  LoginAttemptEntity,
  LoginLockoutEntity,
  MerchantAdminEntity,
} from '@app/database';
import { registerException } from '../common/http/exception-registry';
import { AuthService } from './application/auth.service';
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
  RoleForbiddenException,
  SessionCompromisedException,
} from './application/exceptions/auth.exceptions';
import {
  CUSTOMER_SESSION_ISSUER,
  CustomerSessionIssuerPort,
  IssueCustomerSessionInput,
  IssuedCustomerSession,
} from './application/ports/customer-session-issuer.port';
import {
  TOKEN_SIGNER,
  TokenSignerPort,
} from './application/ports/token-signer.port';
import { TOKEN_VERIFIER } from './application/ports/token-verifier.port';
import { Argon2PasswordHasher } from './infrastructure/hashing/argon2-password-hasher';
import { SqlAdminAccountReader } from './infrastructure/sql-admin-account-reader';
import { SqlAuthSessionStore } from './infrastructure/sql-auth-session-store';
import { SqlLoginAttemptTracker } from './infrastructure/sql-login-attempt-tracker';
import { PUBLIC_JWKS, PublicJwk } from './application/ports/public-jwks.port';
import { tokenSigningProviders } from './infrastructure/signing/token-signing.provider';
import { AdminSessionAuthorizer } from './infrastructure/admin-session-authorizer';
import { RolesGuard } from './presentation/guards/roles.guard';
import { AuthController } from './presentation/auth.controller';
import { JwksController } from './presentation/jwks.controller';
import { BearerAuthGuard } from './presentation/guards/bearer-auth.guard';
import {
  COOKIE_PATH,
  REFRESH_COOKIE,
  clearRefreshCookie,
  setRefreshCookie,
} from './presentation/refresh-cookie.util';

export {
  COOKIE_PATH,
  CUSTOMER_SESSION_ISSUER,
  PUBLIC_JWKS,
  REFRESH_COOKIE,
  clearRefreshCookie,
  setRefreshCookie,
};
export type {
  CustomerSessionIssuerPort,
  IssueCustomerSessionInput,
  IssuedCustomerSession,
  PublicJwk,
};

registerException(InvalidAdminSessionException, 401, 'UNAUTHENTICATED');
registerException(RoleForbiddenException, 403, 'FORBIDDEN');
registerException(MerchantRequiredException, 403, 'MERCHANT_REQUIRED');
registerException(EmailTakenException, 409, 'EMAIL_TAKEN');
registerException(AccountLockedException, 423, 'ACCOUNT_LOCKED');
registerException(LoginRateLimitedException, 429, 'RATE_LIMITED');
registerException(AuthUnavailableException, 503, 'AUTH_UNAVAILABLE');
registerException(InvalidCredentialsException, 401, 'INVALID_CREDENTIALS');
registerException(RefreshTokenInvalidException, 401, 'REFRESH_TOKEN_INVALID');
registerException(RefreshTokenExpiredException, 401, 'REFRESH_TOKEN_EXPIRED');
registerException(RefreshTokenRevokedException, 401, 'REFRESH_TOKEN_REVOKED');
registerException(SessionCompromisedException, 401, 'SESSION_COMPROMISED');

@Module({
  imports: [
    TypeOrmModule.forFeature([
      MerchantAdminEntity,
      AuthSessionEntity,
      AuthEventEntity,
      LoginAttemptEntity,
      LoginLockoutEntity,
    ]),
  ],
  controllers: [AuthController, JwksController],
  exports: [
    TOKEN_VERIFIER,
    PUBLIC_JWKS,
    CUSTOMER_SESSION_ISSUER,
    BearerAuthGuard,
    RolesGuard,
    AdminSessionAuthorizer,
  ],
  providers: [
    SqlAdminAccountReader,
    SqlAuthSessionStore,
    SqlLoginAttemptTracker,
    Argon2PasswordHasher,
    ...tokenSigningProviders,
    BearerAuthGuard,
    RolesGuard,
    AdminSessionAuthorizer,
    {
      provide: AuthService,
      useFactory: (
        accounts: SqlAdminAccountReader,
        sessions: SqlAuthSessionStore,
        attempts: SqlLoginAttemptTracker,
        hasher: Argon2PasswordHasher,
        signer: TokenSignerPort,
        config: ConfigService,
      ) =>
        new AuthService(
          accounts,
          sessions,
          attempts,
          hasher,
          signer,
          config.authAccessTokenTtlSeconds,
        ),
      inject: [
        SqlAdminAccountReader,
        SqlAuthSessionStore,
        SqlLoginAttemptTracker,
        Argon2PasswordHasher,
        TOKEN_SIGNER,
        ConfigService,
      ],
    },
    {
      provide: CUSTOMER_SESSION_ISSUER,
      useExisting: AuthService,
    },
  ],
})
export class AuthModule {}
