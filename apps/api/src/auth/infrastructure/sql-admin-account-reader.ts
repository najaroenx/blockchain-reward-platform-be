import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import {
  AdminAccount,
  PlatformAccount,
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

  async findByUsername(
    username: string,
    manager?: EntityManager,
  ): Promise<PlatformAccount | null> {
    const [account] = await (manager ?? this.dataSource.manager).query<
      PlatformAccount[]
    >(
      `SELECT id, password_hash AS "passwordHash", disabled_at AS "disabledAt"
       FROM platform_admin WHERE username=$1 ${manager ? 'FOR SHARE' : ''}`,
      [username],
    );
    return account ?? null;
  }

  findByEmail(emailNormalized: string): Promise<AdminAccount | null> {
    return this.queryByEmail(this.dataSource.manager, emailNormalized, false);
  }

  findByEmailForUpdate(
    emailNormalized: string,
    manager: EntityManager,
  ): Promise<AdminAccount | null> {
    return this.queryByEmail(manager, emailNormalized, true);
  }

  private async queryByEmail(
    manager: EntityManager,
    emailNormalized: string,
    lock: boolean,
  ): Promise<AdminAccount | null> {
    const rows: AdminAccountRow[] = await manager.query(
      `SELECT ma.id, ma.merchant_id, ma.password_hash, ma.disabled_at, m.status
       FROM merchant_admin ma
       JOIN merchant m ON m.id = ma.merchant_id
       WHERE ma.email_normalized = $1
       ${lock ? 'FOR UPDATE OF ma' : ''}`,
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

  async findEnabledMerchantId(adminId: string): Promise<string | null> {
    const rows: Array<{ merchant_id: string }> = await this.dataSource.query(
      `SELECT merchant_id FROM merchant_admin WHERE id = $1 AND disabled_at IS NULL`,
      [adminId],
    );
    return rows[0]?.merchant_id ?? null;
  }

  async touchLastLogin(adminId: string, manager: EntityManager): Promise<void> {
    await manager.query(
      `UPDATE merchant_admin SET last_login_at = $1 WHERE id = $2`,
      [new Date(), adminId],
    );
  }
}
