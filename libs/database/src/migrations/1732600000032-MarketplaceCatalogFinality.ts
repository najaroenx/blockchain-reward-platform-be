import { MigrationInterface, QueryRunner } from 'typeorm';

export class MarketplaceCatalogFinality1732600000032
  implements MigrationInterface
{
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER FUNCTION f_reorg_review_reason(bigint, bigint, integer)
        RENAME TO f_reorg_review_reason_before_catalog;

      CREATE FUNCTION f_reorg_review_reason(p_fork bigint, p_depth bigint, p_limit integer)
      RETURNS text LANGUAGE sql STABLE AS $$
        SELECT coalesce(f_reorg_review_reason_before_catalog(p_fork, p_depth, p_limit),
          CASE WHEN EXISTS (
            SELECT 1 FROM marketplace_projection_checkpoint checkpoint
              JOIN indexer_cursor cursor ON cursor.id = 'main'
                AND cursor.contract_address = checkpoint.marketplace_address
             WHERE checkpoint.indexed_block >= p_fork
          ) THEN 'fork crosses the finalized Marketplace catalog checkpoint' END)
      $$;
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP FUNCTION f_reorg_review_reason(bigint, bigint, integer);
      ALTER FUNCTION f_reorg_review_reason_before_catalog(bigint, bigint, integer)
        RENAME TO f_reorg_review_reason;
    `);
  }
}
