import {
  InvalidIdempotencyKeyException,
  MissingIdempotencyKeyException,
} from './idempotency.exceptions';
import { IdempotencyOperation } from './idempotency-scope';
import {
  IDEMPOTENCY_TTL_MS,
  idempotencyFingerprint,
  prepareIdempotency,
  requireIdempotencyKey,
} from './idempotency-request';

describe('idempotency-request', () => {
  describe('requireIdempotencyKey', () => {
    it('throws MissingIdempotencyKeyException when header is undefined or empty', () => {
      expect(() => requireIdempotencyKey(undefined)).toThrow(
        MissingIdempotencyKeyException,
      );
      expect(() => requireIdempotencyKey('')).toThrow(
        MissingIdempotencyKeyException,
      );
    });

    it('throws InvalidIdempotencyKeyException when blank, shorter than 8, or longer than 255 chars', () => {
      expect(() => requireIdempotencyKey('        ')).toThrow(
        InvalidIdempotencyKeyException,
      );
      expect(() => requireIdempotencyKey('1234567')).toThrow(
        InvalidIdempotencyKeyException,
      );
      expect(() => requireIdempotencyKey('a'.repeat(256))).toThrow(
        InvalidIdempotencyKeyException,
      );
    });

    it('accepts keys between 8 and 255 characters', () => {
      expect(requireIdempotencyKey('12345678')).toBe('12345678');
      const max = 'k'.repeat(255);
      expect(requireIdempotencyKey(max)).toBe(max);
    });
  });

  describe('idempotencyFingerprint', () => {
    it('produces an identical 66-character 0x-prefixed hash regardless of object key order', () => {
      const fp1 = idempotencyFingerprint({ b: 2, a: { y: true, x: [1, 2] } });
      const fp2 = idempotencyFingerprint({ a: { x: [1, 2], y: true }, b: 2 });

      expect(fp1).toBe(fp2);
      expect(fp1).toMatch(/^0x[0-9a-f]{64}$/);
    });
  });

  describe('prepareIdempotency', () => {
    it('validates the key and returns scope, fingerprint, and a 72-hour expiry by default', () => {
      const now = new Date('2026-12-17T00:00:00.000Z');
      const prepared = prepareIdempotency({
        key: '11111111-2222-3333-4444-555555555555',
        actor: { kind: 'MERCHANT', id: 'mch_1' },
        operation: IdempotencyOperation.CREATE_LISTING,
        payload: { unitPrice: '100' },
        now,
      });

      expect(prepared.scope).toBe('merchant:mch_1');
      expect(prepared.idempotencyKey).toBe(
        '11111111-2222-3333-4444-555555555555',
      );
      expect(prepared.fingerprint).toMatch(/^0x[0-9a-f]{64}$/);
      expect(prepared.expiresAt.getTime()).toBe(
        now.getTime() + IDEMPOTENCY_TTL_MS,
      );
    });
  });
});
