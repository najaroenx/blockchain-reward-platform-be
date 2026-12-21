import { MigrationInterface, QueryRunner } from 'typeorm';

export class OperationHistoryIndex1732600000028 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'CREATE INDEX ix_operation_actor_page ON operation (actor_scope, created_at DESC, id DESC)',
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP INDEX ix_operation_actor_page');
  }
}
