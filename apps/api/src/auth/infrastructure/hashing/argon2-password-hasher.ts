import { Injectable } from '@nestjs/common';
import * as argon2 from 'argon2';
import { PasswordHasherPort } from '../../application/ports/password-hasher.port';

/**
 * `merchant_admin.password_hash` has a DB CHECK requiring `$argon2id$` — this is
 * the only hasher that may produce or consume values for that column
 * (ck_admin_password_hash, migration 1732600000002).
 */
@Injectable()
export class Argon2PasswordHasher implements PasswordHasherPort {
  async hash(plain: string): Promise<string> {
    return argon2.hash(plain, { type: argon2.argon2id });
  }

  async verify(hashed: string, plain: string): Promise<boolean> {
    try {
      return await argon2.verify(hashed, plain);
    } catch {
      return false;
    }
  }
}
