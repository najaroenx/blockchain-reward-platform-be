import { StoredSession } from '../dto/stored-session.dto';

export interface CreateSessionInput {
  readonly sessionId: string;
  readonly adminId: string;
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

export interface AuthSessionStorePort {
  findByToken(refreshToken: string): Promise<StoredSession | null>;

  rotate(current: StoredSession, input: RotateSessionInput): Promise<void>;

  revokeFamily(familyId: string, reason: string): Promise<number>;

  revoke(sessionId: string, reason: string): Promise<void>;

  revokeAllForAdmin(
    adminId: string,
    reason: string,
    platform?: boolean,
  ): Promise<number>;

  listLiveForAdmin(
    adminId: string,
    platform?: boolean,
  ): Promise<readonly StoredSession[]>;
}
