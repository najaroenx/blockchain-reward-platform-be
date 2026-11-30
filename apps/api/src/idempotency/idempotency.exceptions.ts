/** `(scope, key)` was reused with a different request fingerprint. */
export class IdempotencyKeyConflictException extends Error {}

/** `(scope, key)` is reserved by a request that has not completed yet. */
export class IdempotencyInProgressException extends Error {}
