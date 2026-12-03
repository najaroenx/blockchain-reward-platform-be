import { MigrationInterface, QueryRunner } from 'typeorm';

export class LoginAttemptLookups1732600000026 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE login_attempt ADD COLUMN counts_for_lockout boolean NOT NULL DEFAULT false;
      UPDATE login_attempt SET counts_for_lockout = true WHERE failure_code = 'BAD_CREDENTIALS';
      ALTER TABLE login_attempt ADD CONSTRAINT ck_login_attempt_counts_for_lockout
        CHECK (NOT counts_for_lockout OR failure_code IS NOT DISTINCT FROM 'BAD_CREDENTIALS');
      CREATE INDEX ix_login_attempt_ip_created_at
        ON login_attempt (ip_hash, created_at);
      CREATE INDEX ix_login_attempt_failure_identifier_created_at
        ON login_attempt (identifier_hash, created_at)
        WHERE counts_for_lockout;
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP INDEX ix_login_attempt_failure_identifier_created_at;
      DROP INDEX ix_login_attempt_ip_created_at;
      ALTER TABLE login_attempt DROP CONSTRAINT ck_login_attempt_counts_for_lockout;
      ALTER TABLE login_attempt DROP COLUMN counts_for_lockout;
    `);
  }
}
