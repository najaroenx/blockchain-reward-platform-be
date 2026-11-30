export interface AdminAccount {
  readonly id: string;
  readonly merchantId: string;
  readonly passwordHash: string;
  readonly disabledAt: Date | null;
  readonly merchantStatus: string;
}

export interface AdminAccountReaderPort {
  findByEmail(emailNormalized: string): Promise<AdminAccount | null>;

  /** True if the account is disabled, or no longer exists. */
  isDisabled(adminId: string): Promise<boolean>;

  touchLastLogin(adminId: string): Promise<void>;
}
