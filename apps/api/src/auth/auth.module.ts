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
  InvalidCredentialsException,
  LoginRateLimitedException,
  RefreshTokenExpiredException,
  RefreshTokenInvalidException,
  RefreshTokenRevokedException,
  SessionCompromisedException,
} from './application/exceptions/auth.exceptions';
import {
  TOKEN_SIGNER,
  TokenSignerPort,
} from './application/ports/token-signer.port';
import { TOKEN_VERIFIER } from './application/ports/token-verifier.port';
import { Argon2PasswordHasher } from './infrastructure/hashing/argon2-password-hasher';
import { SqlAdminAccountReader } from './infrastructure/sql-admin-account-reader';
import { SqlAuthSessionStore } from './infrastructure/sql-auth-session-store';
import { SqlLoginAttemptTracker } from './infrastructure/sql-login-attempt-tracker';
import { tokenSigningProviders } from './infrastructure/signing/token-signing.provider';
import { AuthController } from './presentation/auth.controller';
import { BearerAuthGuard } from './presentation/guards/bearer-auth.guard';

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
  controllers: [AuthController],
  exports: [TOKEN_VERIFIER],
  providers: [
    SqlAdminAccountReader,
    SqlAuthSessionStore,
    SqlLoginAttemptTracker,
    Argon2PasswordHasher,
    ...tokenSigningProviders,
    BearerAuthGuard,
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
  ],
})
export class AuthModule {}
