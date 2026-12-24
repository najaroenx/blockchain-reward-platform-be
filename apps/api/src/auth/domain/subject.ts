import { ActorKind } from '../../common/domain/enums';

export type SubjectKind =
  | ActorKind.MERCHANT_ADMIN
  | ActorKind.CUSTOMER
  | ActorKind.PLATFORM_ADMIN
  | 'MERCHANT_ADMIN'
  | 'CUSTOMER'
  | 'PLATFORM_ADMIN';

export interface Subject {
  readonly kind: SubjectKind;
  readonly id: string;
  readonly merchantId?: string | null;
}

/** NFC + trim + lowercase, matching the `ck_admin_email_normalized` DB constraint. */
export function normalizeEmail(raw: string): string {
  return raw.normalize('NFC').trim().toLowerCase();
}
