/** `Idempotency-Key` header missing — rejected before touching the DB at all (sequence step 1). */
export class MissingIdempotencyKeyException extends Error {}

/** `merchant_admin.email_normalized` unique violation — same normalized email, different merchant. */
export class AdminEmailConflictException extends Error {}

export class MerchantNotFoundException extends Error {}
