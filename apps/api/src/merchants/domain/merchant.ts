import { createHash } from 'node:crypto';

export type MerchantStatus = 'PENDING' | 'ACTIVE' | 'SUSPENDED' | 'CLOSED';

/** NFC + trim + lowercase, matching the `ck_admin_email_normalized` DB constraint. */
export function normalizeEmail(raw: string): string {
  return raw.normalize('NFC').trim().toLowerCase();
}

/** This project's convention for hash-shaped columns: lowercase `0x` + 64 hex chars. */
export function sha256Hex(value: string): string {
  return '0x' + createHash('sha256').update(value).digest('hex');
}

/**
 * `idempotency_key.scope` before there is an authenticated actor to scope
 * to (RFD 3 D1) — plain hex, no `0x`, matching
 * `apps/api/test/sql/feat01_acceptance.sql`'s fixture.
 */
export function anonScopeForEmail(emailNormalized: string): string {
  return 'anon:' + createHash('sha256').update(emailNormalized).digest('hex');
}

/**
 * Deterministic JSON — same object, any key order, same string — so the
 * idempotency `fingerprint` only changes when the request body actually
 * does.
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
