/**
 * Everything the "ADMIT" transaction needs to write, fully computed by the
 * use-case beforehand (normalized email, fingerprint, hash, ids, wallet) —
 * the repository only opens the transaction and inserts rows in order, per
 * the FEAT-01 sequence (see merchants/IMPLEMENTATION_PLAN.md Phase 1.2.6).
 */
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
  /**
   * The 201 body the use-case has already built from the fields above —
   * stored on `idempotency_key.response_body` in the *same* transaction as
   * the rows it describes, so a fresh write and its replay record can
   * never disagree.
   */
  readonly responseStatus: number;
  readonly responseBody: Record<string, unknown>;
}

export interface OnboardMerchantResult {
  /** true when `(scope, idempotencyKey)` already had a completed response — no new rows were written. */
  readonly replay: boolean;
  /** Set when `replay` is true — the exact response stored at completion time. Equal to the input's `responseStatus`/`responseBody` when `replay` is false. */
  readonly responseStatus: number;
  readonly responseBody: Record<string, unknown>;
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

export interface MerchantRepositoryPort {
  onboard(input: OnboardMerchantWrite): Promise<OnboardMerchantResult>;

  findById(merchantId: string): Promise<MerchantView | null>;
}
