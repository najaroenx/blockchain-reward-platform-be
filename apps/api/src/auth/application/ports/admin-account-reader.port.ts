export interface AdminAccount {
  readonly id: string;
  readonly merchantId: string;
  readonly passwordHash: string;
  readonly disabledAt: Date | null;
  readonly merchantStatus: string;
}

export interface AdminAccountReaderPort {
  findByEmail(emailNormalized: string): Promise<AdminAccount | null>;

  /** Returns null if the account is disabled or no longer exists. */
  findEnabledMerchantId(adminId: string): Promise<string | null>;
}
