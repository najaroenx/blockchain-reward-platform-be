export type DepositErrorCode =
  | 'VALIDATION_FAILED'
  | 'FORBIDDEN'
  | 'MERCHANT_NOT_FOUND'
  | 'DEPOSIT_NOT_FOUND'
  | 'RATE_LIMITED'
  | 'DEPOSIT_UNAVAILABLE';

export class DepositError extends Error {
  constructor(readonly code: DepositErrorCode, message: string) {
    super(message);
  }
}

export class DepositRateLimitedError extends DepositError {
  constructor(readonly retryAfterSeconds: number) {
    super('RATE_LIMITED', 'Too many deposits for this merchant.');
  }
}
