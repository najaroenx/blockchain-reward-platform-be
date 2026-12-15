/** `Idempotency-Key` header missing — rejected before touching the DB at all (sequence step 1). */
export class MissingIdempotencyKeyException extends Error {}

/** `merchant_admin.email_normalized` unique violation — same normalized email, different merchant. */
export class AdminEmailConflictException extends Error {}

export class MerchantNotFoundException extends Error {}

export class InvalidMerchantSignupException extends Error {
  constructor() {
    super('Invalid merchant registration.');
  }
}

export class MerchantWalletUnavailableException extends Error {
  constructor(readonly cause?: unknown) {
    super('Wallet reservation is unavailable.');
  }
}

export class MerchantSignupUnavailableException extends Error {
  constructor(readonly cause?: unknown) {
    super('Merchant registration is unavailable.');
  }
}
