import { createHash } from 'node:crypto';
import {
  InvalidIdempotencyKeyException,
  MissingIdempotencyKeyException,
} from './idempotency.exceptions';

export const IDEMPOTENCY_KEY_MIN_LENGTH = 8;
export const IDEMPOTENCY_KEY_MAX_LENGTH = 255;

/**
 * `idempotency_key.expires_at` has no DB default (migration 0002 dropped it) —
 * this project's convention across features is 72 hours.
 */
export const IDEMPOTENCY_TTL_MS = 72 * 60 * 60 * 1000;

export interface PrepareIdempotencyInput {
  readonly key: string | undefined;
  readonly scope: string;
  readonly payload: unknown;
  readonly now?: Date;
  readonly ttlMs?: number;
}

export interface PreparedIdempotency {
  readonly scope: string;
  readonly idempotencyKey: string;
  readonly fingerprint: string;
  readonly expiresAt: Date;
}

/**
 * Validates the `Idempotency-Key` header before any expensive work or DB call,
 * matching the `ck_idem_key_len CHECK (length(key) BETWEEN 8 AND 255)` DB rule.
 */
export function requireIdempotencyKey(raw: string | undefined): string {
  if (!raw) {
    throw new MissingIdempotencyKeyException();
  }
  if (
    !raw.trim() ||
    raw.length < IDEMPOTENCY_KEY_MIN_LENGTH ||
    raw.length > IDEMPOTENCY_KEY_MAX_LENGTH
  ) {
    throw new InvalidIdempotencyKeyException();
  }
  return raw;
}

/** This project's convention for hash-shaped columns: lowercase `0x` + 64 hex chars. */
export function sha256Hex(value: string): string {
  return '0x' + createHash('sha256').update(value).digest('hex');
}

/**
 * Deterministic JSON — same object, any key order, same string — so the
 * idempotency `fingerprint` only changes when the request body actually does.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    return Object.keys(value as Record<string, unknown>)
      .sort((a, b) => a.localeCompare(b))
      .reduce<Record<string, unknown>>((acc, key) => {
        acc[key] = sortKeys((value as Record<string, unknown>)[key]);
        return acc;
      }, {});
  }
  return value;
}

/** Computes a 66-char `0x`-prefixed SHA-256 fingerprint (`ck_idem_fingerprint_len`). */
export function idempotencyFingerprint(payload: unknown): string {
  return sha256Hex(canonicalJson(payload));
}

/**
 * Validates the key and computes `{ scope, idempotencyKey, fingerprint, expiresAt }`
 * ready to be passed from a use-case into its repository port.
 */
export function prepareIdempotency(
  input: PrepareIdempotencyInput,
): PreparedIdempotency {
  const idempotencyKey = requireIdempotencyKey(input.key);
  const baseTime = input.now?.getTime() ?? Date.now();
  const ttlMs = input.ttlMs ?? IDEMPOTENCY_TTL_MS;

  return {
    scope: input.scope,
    idempotencyKey,
    fingerprint: idempotencyFingerprint(input.payload),
    expiresAt: new Date(baseTime + ttlMs),
  };
}
