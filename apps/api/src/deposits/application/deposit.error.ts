export type DepositErrorCode =
  | 'UNAUTHENTICATED'
  | 'VALIDATION_FAILED'
  | 'IDEMPOTENCY_KEY_IN_PROGRESS'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'DEPOSIT_NOT_FOUND'
  | 'DEPOSIT_UNAVAILABLE'
  | 'PAYMENT_UNAVAILABLE';

export class DepositError extends Error {
  constructor(readonly code: DepositErrorCode, message: string) {
    super(message);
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
