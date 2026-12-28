import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { HashPrefix, recordId } from '../../common/hash.util';
import {
  AdminAccount,
  AdminAccountReaderPort,
  EnabledAdmin,
  EnabledCustomer,
  PlatformAccount,
  RegisterAdminRecord,
} from '../application/ports/admin-account-reader.port';

interface AdminAccountRow {
  id: string;
  merchant_id: string | null;
  password_hash: string;
  disabled_at: Date | null;
  status: string | null;
}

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
       LEFT JOIN merchant m ON m.id = ma.merchant_id
       WHERE ma.email_normalized = $1
       ${lock ? 'FOR UPDATE OF ma' : ''}`,
      [emailNormalized],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      merchantId: row.merchant_id ?? null,
      passwordHash: row.password_hash,
      disabledAt: row.disabled_at,
      merchantStatus: row.status ?? null,
    };
  }

  async findEnabledAdmin(adminId: string): Promise<EnabledAdmin | null> {
    const rows: Array<{ id: string; merchant_id: string | null }> =
      await this.dataSource.query(
        `SELECT id, merchant_id FROM merchant_admin WHERE id = $1 AND disabled_at IS NULL`,
        [adminId],
      );
    const row = rows[0];
    if (!row) return null;
    return { id: row.id, merchantId: row.merchant_id ?? null };
  }

  async findEnabledCustomer(
    customerId: string,
    transactionManager?: unknown,
  ): Promise<EnabledCustomer | null> {
    const runner =
      (transactionManager as EntityManager | undefined) ?? this.dataSource;
    const rows: Array<{ id: string }> = await runner.query(
      `SELECT id
         FROM customer
        WHERE id = $1
          AND disabled_at IS NULL
          AND status NOT IN ('SUSPENDED', 'CLOSED')`,
      [customerId],
    );
    const row = rows[0];
    if (!row) return null;
    return { id: row.id };
  }

  async registerAdmin(input: RegisterAdminRecord): Promise<boolean> {
    return this.dataSource.transaction('READ COMMITTED', async (manager) => {
      const inserted: Array<{ id: string }> = await manager.query(
        `INSERT INTO merchant_admin (id, email, email_normalized, password_hash, display_name, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (email_normalized) DO NOTHING
         RETURNING id`,
        [
          input.id,
          input.email,
          input.emailNormalized,
          input.passwordHash,
          input.displayName,
          input.createdAt,
        ],
      );
      if (inserted.length === 0) {
        return false;
      }
      await manager.query(
        `INSERT INTO auth_event (id, subject_kind, subject_id, kind, session_id, ip_hash, metadata, created_at)
         VALUES ($1, 'MERCHANT_ADMIN', $2, 'REGISTER', NULL, $3, '{}'::json, $4)`,
        [
          recordId(HashPrefix.AUTH_EVENT),
          input.id,
          input.ipHash,
          input.createdAt,
        ],
      );
      return true;
    });
  }

  async touchLastLogin(adminId: string, manager: EntityManager): Promise<void> {
    await manager.query(
      `UPDATE merchant_admin SET last_login_at = $1 WHERE id = $2`,
      [new Date(), adminId],
    );
  }
}
