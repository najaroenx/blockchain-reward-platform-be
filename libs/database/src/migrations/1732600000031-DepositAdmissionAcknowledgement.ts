import { MigrationInterface, QueryRunner } from 'typeorm';

export class DepositAdmissionAcknowledgement1732600000031
  implements MigrationInterface
{
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE idempotency_key
        ADD COLUMN deposit_id text REFERENCES thb_deposit(id),
        ADD CONSTRAINT ck_idem_deposit_acknowledgement CHECK (
          deposit_id IS NULL OR (
            operation_id IS NULL AND response_status = 201 AND response_body IS NOT NULL
          ) IS TRUE
        );
      CREATE INDEX ix_idem_deposit ON idempotency_key (deposit_id) WHERE deposit_id IS NOT NULL;
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      LOCK TABLE idempotency_key IN ACCESS EXCLUSIVE MODE;
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM idempotency_key WHERE deposit_id IS NOT NULL) THEN
          RAISE EXCEPTION 'Deposit acknowledgement history exists. Disable admission and preserve the history.'
            USING ERRCODE = 'check_violation';
        END IF;
      END $$;
      DROP INDEX ix_idem_deposit;
      ALTER TABLE idempotency_key
        DROP CONSTRAINT ck_idem_deposit_acknowledgement,
        DROP COLUMN deposit_id;
    `);
  }
}
