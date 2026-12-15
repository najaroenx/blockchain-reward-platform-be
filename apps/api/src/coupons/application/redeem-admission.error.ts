export type RedeemErrorCode =
  | 'REDEEM_UNAVAILABLE'
  | 'WALLET_FORBIDDEN'
  | 'COUPON_TYPE_NOT_FOUND'
  | 'IDEMPOTENCY_KEY_IN_PROGRESS'
  | 'IDEMPOTENCY_KEY_REUSED';

export class RedeemAdmissionError extends Error {
  constructor(readonly code: RedeemErrorCode, message: string) {
    super(message);
  }
}

export function walletForbidden(): RedeemAdmissionError {
  return new RedeemAdmissionError(
    'WALLET_FORBIDDEN',
    'A current session with a wallet authorized for this user is required.',
  );
}
