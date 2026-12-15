import { MigrationInterface, QueryRunner } from 'typeorm';

const maxUint256 = (1n << 256n) - 1n;

export class MarketplaceListingCouponExpiry1732600000029
  implements MigrationInterface
{
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE marketplace_listing_projection
        ADD COLUMN coupon_expires_at numeric(78, 0),
        ADD CONSTRAINT ck_marketplace_listing_coupon_expiry
          CHECK (coupon_expires_at BETWEEN 0 AND ${maxUint256});

      COMMENT ON COLUMN marketplace_listing_projection.coupon_expires_at IS
        'Coupon.getCouponData(typeId).expireDate in Unix seconds from the marketplace''s verified Coupon deployment. NULL means unknown.';

      CREATE INDEX ix_marketplace_listing_active_order
        ON marketplace_listing_projection (chain_id, marketplace_address, listed_at DESC, listing_id)
        INCLUDE (coupon_expires_at)
        WHERE active AND coupon_expires_at IS NOT NULL;
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP INDEX ix_marketplace_listing_active_order;
      ALTER TABLE marketplace_listing_projection DROP COLUMN coupon_expires_at;
    `);
  }
}
