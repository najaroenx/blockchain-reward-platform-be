import { VerifiedToken } from '../../../auth/application/ports/token-verifier.port';

export interface AdmitMerchantWrite {
  readonly scope: string;
  readonly idempotencyKey: string;
  readonly fingerprint: string;
  readonly idempotencyExpiresAt: Date;
  readonly merchantId: string;
  readonly merchantName: string;
  readonly createdAt: Date;
  readonly adminId: string;
  readonly wallet: {
    readonly id: string;
    readonly address: string;
    readonly keyRef: string;
  } | null;
  readonly operationId: string;
  readonly outboxId: string;
  readonly responseStatus: number;
  readonly responseBody: Record<string, unknown> | null;
}

export type AdminSessionLookup =
  | { readonly status: 'MISSING_OR_INVALID_SESSION' }
  | { readonly status: 'DISABLED' }
  | {
      readonly status: 'LIVE';
      readonly adminId: string;
      readonly merchantId: string | null;
    };

export interface SavedMerchantSignup {
  readonly fingerprint: string;
  readonly responseStatus: number | null;
  readonly responseBody: Record<string, unknown> | null;
}

export interface MerchantView {
  readonly merchantId: string;
  readonly name: string;
  readonly status: string;
  readonly createdAt: Date;
  readonly activatedAt: Date | null;
  readonly walletAddress: string | null;
  readonly walletReady: boolean;
}

export type AuthorizedMerchantViewer =
  | { readonly kind: 'PLATFORM_ADMIN' }
  | { readonly kind: 'MERCHANT_ADMIN'; readonly merchantId: string | null };

export interface MerchantSignupStore {
  inspectAdminSession(
    adminId: string,
    sessionId: string,
  ): Promise<AdminSessionLookup>;
  findSignup(key: string): Promise<SavedMerchantSignup | null>;
  admitMerchant(
    input: AdmitMerchantWrite,
  ): Promise<{ httpStatus: number; body: Record<string, unknown> }>;
}

export interface MerchantRepositoryPort {
  withSignupLock<T>(
    scope: string,
    work: (store: MerchantSignupStore) => Promise<T>,
  ): Promise<T>;
  authorizeViewer(identity: VerifiedToken): Promise<AuthorizedMerchantViewer>;
  findById(merchantId: string): Promise<MerchantView | null>;
}
