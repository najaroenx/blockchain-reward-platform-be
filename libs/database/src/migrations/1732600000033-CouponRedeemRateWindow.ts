import { MigrationInterface, QueryRunner } from 'typeorm';

export class CouponRedeemRateWindow1732600000033 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE coupon_redeem_rate_window (
        actor_scope text PRIMARY KEY,
        started_at timestamptz NOT NULL,
        accepted_count integer NOT NULL CHECK (accepted_count > 0)
      );
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE coupon_redeem_rate_window');
  }
}
