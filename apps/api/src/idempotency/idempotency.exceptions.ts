/** `Idempotency-Key` header missing — rejected before touching the DB. */
export class MissingIdempotencyKeyException extends Error {
  constructor(message = 'Idempotency-Key header is required') {
    super(message);
  }
}

/** `Idempotency-Key` fails `ck_idem_key_len` (8..255 chars, non-blank). */
export class InvalidIdempotencyKeyException extends Error {
  constructor(
    message = 'Idempotency-Key must be between 8 and 255 non-whitespace characters',
  ) {
    super(message);
  }
}

/** `(scope, key)` was reused with a different request fingerprint. */
export class IdempotencyKeyConflictException extends Error {}

/** `(scope, key)` is reserved by a request that has not completed yet. */
export class IdempotencyInProgressException extends Error {}
