import { MigrationInterface, QueryRunner } from 'typeorm';

const policyId = 'fin_v1';
const policyNote = 'Reward Platform FEAT-14 reference (1732600000024)';

export class SeedRewardFinalityPolicy1732600000024
  implements MigrationInterface
{
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'LOCK TABLE finality_config IN SHARE ROW EXCLUSIVE MODE',
    );
    await queryRunner.query(
      `INSERT INTO finality_config (id, depth_blocks, effective_from, note)
       SELECT $1, 12, now(), $2
       WHERE NOT EXISTS (SELECT 1 FROM finality_config)`,
      [policyId, policyNote],
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DELETE FROM finality_config
       WHERE id = $1 AND depth_blocks = 12 AND note = $2`,
      [policyId, policyNote],
    );
  }
}
