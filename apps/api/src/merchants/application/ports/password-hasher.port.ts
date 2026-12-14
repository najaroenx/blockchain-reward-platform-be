/** Same shape as auth's `PasswordHasherPort` — `merchant_admin.password_hash` has the same `$argon2id$` DB CHECK as `auth`'s accounts. */
export interface PasswordHasherPort {
  hash(plain: string): Promise<string>;

  verify(hashed: string, plain: string): Promise<boolean>;
}
