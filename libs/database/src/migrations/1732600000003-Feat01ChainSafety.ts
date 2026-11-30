import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Ported 1:1 from legacy-python/migrations/versions/0003_feat01_chain_safety.py
 * (SQL captured via `alembic upgrade/downgrade --sql`, PostgreSQL dialect).
 */
export class Feat01ChainSafety1732600000003 implements MigrationInterface {
  name = 'Feat01ChainSafety1732600000003';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE UNIQUE INDEX uq_provision_inflight ON operation (subject_id) WHERE kind = 'MERCHANT_PROVISION' AND status NOT IN ('FINALIZED', 'CHAIN_REVERTED');`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX uq_signer_nonce ON operation_step (signer_address, nonce) WHERE signer_address IS NOT NULL AND nonce IS NOT NULL;`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX uq_step_txhash ON operation_step (tx_hash) WHERE tx_hash IS NOT NULL;`,
    );
    await queryRunner.query(
      `ALTER TABLE outbox ADD CONSTRAINT ck_outbox_topic_version CHECK (topic ~ '\\.v[0-9]+$');`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE outbox DROP CONSTRAINT ck_outbox_topic_version;`,
    );
    await queryRunner.query(`DROP INDEX uq_step_txhash;`);
    await queryRunner.query(`DROP INDEX uq_signer_nonce;`);
    await queryRunner.query(`DROP INDEX uq_provision_inflight;`);
  }
}
