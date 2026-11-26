import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Ported 1:1 from legacy-python/migrations/versions/0005_feat03_revoke_reason.py
 * (SQL captured via `alembic upgrade/downgrade --sql`, PostgreSQL dialect).
 */
export class Feat03RevokeReason1732600000005 implements MigrationInterface {
  name = 'Feat03RevokeReason1732600000005';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE auth_session ADD CONSTRAINT ck_auth_session_revoked_reason_enum CHECK (revoked_reason IS NULL OR revoked_reason IN ('LOGOUT', 'ROTATED', 'REUSE_DETECTED', 'PASSWORD_CHANGED', 'ADMIN_REVOKED', 'EXPIRED'));`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE auth_session DROP CONSTRAINT ck_auth_session_revoked_reason_enum;`,
    );
  }
}
