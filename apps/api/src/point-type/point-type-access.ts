import { ForbiddenException } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { VerifiedToken } from '../auth/application/ports/token-verifier.port';

export async function authorizePointMerchant(
  db: EntityManager,
  { subject, sessionId }: VerifiedToken,
): Promise<string> {
  if (subject.kind !== 'MERCHANT_ADMIN' || !subject.merchantId) {
    throw new ForbiddenException();
  }
  const rows = await db.query<unknown[]>(
    `SELECT 1 FROM merchant m
       JOIN merchant_admin a ON a.merchant_id = m.id
       JOIN auth_session s ON s.merchant_admin_id = a.id
      WHERE m.id = $1 AND m.status = 'ACTIVE' AND a.id = $2 AND a.disabled_at IS NULL
        AND s.id = $3 AND s.subject_kind = 'MERCHANT_ADMIN'
        AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
      FOR SHARE OF m, a, s`,
    [subject.merchantId, subject.id, sessionId],
  );
  if (!rows.length) throw new ForbiddenException();
  return subject.merchantId;
}
