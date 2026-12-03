import { AdminAccount } from './admin-account-reader.port';
import { CreateSessionInput } from './auth-session-store.port';

export interface LoginAttempt {
  readonly id: string;
  readonly identifierHash: Buffer;
}

export interface SuccessfulLogin {
  readonly attempt: LoginAttempt;
  readonly emailNormalized: string;
  readonly account: AdminAccount;
  readonly session: CreateSessionInput;
}

export interface LoginAttemptTrackerPort {
  reserve(input: {
    identifierHash: Buffer;
    ipHash: Buffer;
  }): Promise<LoginAttempt>;

  recordFailure(attempt: LoginAttempt): Promise<void>;

  completeSuccess(
    input: SuccessfulLogin,
  ): Promise<Pick<AdminAccount, 'merchantStatus'>>;
}
