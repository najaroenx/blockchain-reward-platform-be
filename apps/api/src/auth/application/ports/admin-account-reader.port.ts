export interface AdminAccount {
  readonly id: string;
  readonly merchantId: string | null;
  readonly passwordHash: string;
  readonly disabledAt: Date | null;
  readonly merchantStatus: string | null;
}

export type PlatformAccount = Omit<
  AdminAccount,
  'merchantId' | 'merchantStatus'
>;

export interface EnabledAdmin {
  readonly id: string;
  readonly merchantId: string | null;
}

export interface RegisterAdminRecord {
  readonly id: string;
  readonly email: string;
  readonly emailNormalized: string;
  readonly passwordHash: string;
  readonly displayName: string;
  readonly createdAt: Date;
  readonly ipHash: Buffer;
}

export interface AdminAccountReaderPort {
  findByUsername(username: string): Promise<PlatformAccount | null>;
  findByEmail(emailNormalized: string): Promise<AdminAccount | null>;
  findEnabledAdmin(adminId: string): Promise<EnabledAdmin | null>;
  registerAdmin(input: RegisterAdminRecord): Promise<boolean>;
}
