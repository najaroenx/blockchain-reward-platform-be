import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import {
  AdminAccount,
  AdminAccountReaderPort,
} from '../application/ports/admin-account-reader.port';

interface AdminAccountRow {
  id: string;
  merchant_id: string;
  password_hash: string;
  disabled_at: Date | null;
  status: string;
}

/**
 * `merchant` has no @Entity yet (no feature has claimed it) — joined with a
 * raw parameterized query instead, same as legacy-python's plain `sa.Table`.
 */
@Injectable()
export class SqlAdminAccountReader implements AdminAccountReaderPort {
  constructor(private readonly dataSource: DataSource) {}

  async findByEmail(emailNormalized: string): Promise<AdminAccount | null> {
    const rows: AdminAccountRow[] = await this.dataSource.query(
      `SELECT ma.id, ma.merchant_id, ma.password_hash, ma.disabled_at, m.status
       FROM merchant_admin ma
       JOIN merchant m ON m.id = ma.merchant_id
       WHERE ma.email_normalized = $1`,
      [emailNormalized],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      merchantId: row.merchant_id,
      passwordHash: row.password_hash,
      disabledAt: row.disabled_at,
      merchantStatus: row.status,
    };
  }

  async isDisabled(adminId: string): Promise<boolean> {
    const rows: Array<{ disabled_at: Date | null }> =
      await this.dataSource.query(
        `SELECT disabled_at FROM merchant_admin WHERE id = $1`,
        [adminId],
      );
    return rows.length === 0 || rows[0].disabled_at !== null;
  }

  async touchLastLogin(adminId: string): Promise<void> {
    await this.dataSource.query(
      `UPDATE merchant_admin SET last_login_at = $1 WHERE id = $2`,
      [new Date(), adminId],
    );
  }
}
