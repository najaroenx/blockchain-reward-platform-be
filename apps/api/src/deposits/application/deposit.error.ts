export type DepositErrorCode =
  | 'UNAUTHENTICATED'
  | 'VALIDATION_FAILED'
  | 'IDEMPOTENCY_KEY_IN_PROGRESS'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'DEPOSIT_NOT_FOUND'
  | 'RATE_LIMITED'
  | 'DEPOSIT_UNAVAILABLE'
  | 'PAYMENT_UNAVAILABLE';

export class DepositError extends Error {
  constructor(readonly code: DepositErrorCode, message: string) {
    super(message);
  }
}

export class DepositRateLimitedError extends DepositError {
  constructor(readonly retryAfterSeconds: number) {
    super('RATE_LIMITED', 'Too many deposit checkouts for this merchant.');
  }
}

export function unauthenticatedDeposit(): DepositError {
  return new DepositError(
    'UNAUTHENTICATED',
    'A current merchant administrator session is required.',
  );
}

export function paymentUnavailable(): DepositError {
  return new DepositError(
    'PAYMENT_UNAVAILABLE',
    'Payment instructions are unavailable.',
  );
}
