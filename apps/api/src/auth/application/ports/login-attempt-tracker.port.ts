export interface LoginAttemptTrackerPort {
  isLocked(identifierHash: Buffer): Promise<boolean>;

  recordFailure(identifierHash: Buffer, ipHash: Buffer): Promise<void>;

  recordSuccess(identifierHash: Buffer, ipHash: Buffer): Promise<void>;
}
