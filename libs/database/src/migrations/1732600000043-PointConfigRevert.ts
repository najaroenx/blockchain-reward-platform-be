import { MigrationInterface, QueryRunner } from 'typeorm';

export class PointConfigRevert1732600000043 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE point_config_revert (
        step_id text NOT NULL REFERENCES operation_step(id) ON DELETE CASCADE,
        tx_hash varchar(66) PRIMARY KEY CHECK (length(tx_hash) = 66),
        nonce bigint NOT NULL CHECK (nonce >= 0),
        block_number bigint NOT NULL CHECK (block_number > 0),
        block_hash varchar(66) NOT NULL CHECK (length(block_hash) = 66),
        UNIQUE (step_id, nonce)
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        LOCK TABLE point_config_revert IN ACCESS EXCLUSIVE MODE;
        IF EXISTS (SELECT 1 FROM point_config_revert) THEN
          RAISE EXCEPTION 'Cannot discard finalized configuration retry history';
        END IF;
        DROP TABLE point_config_revert;
      END $$
    `);
  }
}
