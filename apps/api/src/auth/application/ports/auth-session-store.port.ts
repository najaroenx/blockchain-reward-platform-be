import { Subject } from '../../domain/subject';
import { StoredSession } from '../dto/stored-session.dto';
import { VerifiedToken } from './token-verifier.port';

export interface CreateSessionInput {
  readonly sessionId: string;
  readonly adminId: string;
  readonly familyId: string;
  readonly refreshToken: string;
  readonly expiresAt: Date;
  readonly userAgentHash: Buffer | null;
  readonly ipHash: Buffer | null;
}

export interface CreateCustomerSessionInput {
  readonly sessionId: string;
  readonly customerId: string;
  readonly familyId: string;
  readonly refreshToken: string;
  readonly expiresAt: Date;
  readonly userAgentHash: Buffer | null;
  readonly ipHash: Buffer | null;
}

export interface RotateSessionInput {
  readonly nextSessionId: string;
  readonly refreshToken: string;
  readonly expiresAt: Date;
  readonly ipHash: Buffer | null;
}

export interface RotateOrRejectInput {
  readonly sessionId: string;
  readonly nextSessionId: string;
  readonly nextRefreshToken: string;
  readonly expiresAt: Date;
  readonly ipHash: Buffer | null;
}

export type RotateSessionOutcome =
  | {
      readonly outcome: 'rotated';
      readonly subjectKind: 'MERCHANT_ADMIN' | 'CUSTOMER';
      readonly subjectId: string;
      readonly merchantId: string | null;
    }
  | {
      readonly outcome: 'compromised';
      readonly familyId: string;
      readonly revokedCount: number;
    }
  | { readonly outcome: 'revoked' }
  | { readonly outcome: 'expired' };

export type RefreshTransactionOutcome = RotateSessionOutcome;

export interface RevokeAllOptions {
  readonly initiatingSessionId?: string | null;
  readonly ipHash?: Buffer | null;
  readonly callerIdentity?: VerifiedToken;
}

export interface AuthSessionStorePort {
  createCustomerSession(
    input: CreateCustomerSessionInput,
    transactionManager?: unknown,
  ): Promise<boolean>;

  findByToken(refreshToken: string): Promise<StoredSession | null>;

  requireLiveSession(identity: VerifiedToken): Promise<void>;

  rotateOrReject(input: RotateOrRejectInput): Promise<RotateSessionOutcome>;

  revokeFamily(
    familyId: string,
    reason: string,
    options?: {
      readonly sessionId?: string | null;
      readonly ipHash?: Buffer | null;
    },
  ): Promise<number>;

  revoke(
    sessionId: string,
    reason: string,
    ipHash?: Buffer | null,
  ): Promise<void>;

  revokeAllForSubject(
    subject: Subject,
    reason: string,
    options?: RevokeAllOptions,
  ): Promise<number>;

  listLiveForSubject(subject: Subject): Promise<readonly StoredSession[]>;
}
