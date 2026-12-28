import { MigrationInterface, QueryRunner } from 'typeorm';

export class Feat03SessionSubjectIndexes1732600000040
  implements MigrationInterface
{
  name = 'Feat03SessionSubjectIndexes1732600000040';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE INDEX ix_session_merchant_admin
        ON auth_session (merchant_admin_id)
        WHERE merchant_admin_id IS NOT NULL;

      CREATE INDEX ix_session_customer
        ON auth_session (customer_id)
        WHERE customer_id IS NOT NULL;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP INDEX ix_session_customer;
      DROP INDEX ix_session_merchant_admin;
    `);
  }
}
