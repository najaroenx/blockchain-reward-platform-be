export interface OnboardMerchantWrite {
  readonly scope: string;
  readonly idempotencyKey: string;
  readonly fingerprint: string;
  readonly idempotencyExpiresAt: Date;
  readonly merchantId: string;
  readonly merchantName: string;
  readonly createdAt: Date;
  readonly adminId: string;
  readonly adminEmail: string;
  readonly adminEmailNormalized: string;
  readonly adminPasswordHash: string;
  readonly adminDisplayName: string;
  readonly walletId: string;
  readonly walletAddress: string;
  readonly walletKeyRef: string;
  readonly operationId: string;
  readonly outboxId: string;
  readonly responseStatus: number;
  readonly responseBody: Record<string, unknown>;
}

export interface BindMerchantWrite {
  readonly scope: string;
  readonly idempotencyKey: string;
  readonly fingerprint: string;
  readonly idempotencyExpiresAt: Date;
  readonly merchantId: string;
  readonly merchantName: string;
  readonly createdAt: Date;
  readonly adminId: string;
  readonly walletId: string;
  readonly walletAddress: string;
  readonly walletKeyRef: string;
  readonly operationId: string;
  readonly outboxId: string;
  readonly responseStatus: number;
  readonly responseBody: Record<string, unknown>;
}

export interface AuthenticatedAdminSession {
  readonly adminId: string;
  readonly email: string;
  readonly merchantId: string | null;
}

export interface SavedMerchantSignup {
  readonly fingerprint: string;
  readonly responseStatus: number | null;
  readonly responseBody: Record<string, unknown> | null;
  readonly adminPasswordHash: string | null;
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

export interface MerchantSignupStore {
  findSignup(key: string): Promise<SavedMerchantSignup | null>;
  hasAdminEmail(emailNormalized: string): Promise<boolean>;
  onboard(input: OnboardMerchantWrite): Promise<void>;
  findAuthenticatedAdmin(
    adminId: string,
    sessionId: string,
  ): Promise<AuthenticatedAdminSession | null>;
  bindMerchant(input: BindMerchantWrite): Promise<void>;
}

export interface MerchantRepositoryPort {
  withSignupLock<T>(
    scope: string,
    work: (store: MerchantSignupStore) => Promise<T>,
  ): Promise<T>;
  findById(merchantId: string): Promise<MerchantView | null>;
}
