import { MigrationInterface, QueryRunner } from 'typeorm';

export class DepositCheckoutRateLookup1732600000034
  implements MigrationInterface
{
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE INDEX ix_thb_deposit_merchant_created
        ON thb_deposit (holder_id, created_at DESC) WHERE holder_kind = 'MERCHANT'
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP INDEX ix_thb_deposit_merchant_created');
  }
}
