export type MerchantStatus = 'PENDING' | 'ACTIVE' | 'SUSPENDED' | 'CLOSED';

/** NFC + trim + lowercase, matching the `ck_admin_email_normalized` DB constraint. */
export function normalizeEmail(raw: string): string {
  return raw.normalize('NFC').trim().toLowerCase();
}
