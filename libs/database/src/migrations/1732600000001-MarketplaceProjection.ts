import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Ported 1:1 from legacy-python/migrations/versions/0001_marketplace_projection.py
 * (SQL captured via `alembic upgrade/downgrade --sql`, PostgreSQL dialect).
 */
export class MarketplaceProjection1732600000001 implements MigrationInterface {
  name = 'MarketplaceProjection1732600000001';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE marketplace_projection_checkpoint (
    chain_id BIGINT NOT NULL, 
    marketplace_address VARCHAR(42) NOT NULL, 
    indexed_block BIGINT NOT NULL, 
    PRIMARY KEY (chain_id, marketplace_address)
);`);
    await queryRunner.query(`CREATE TABLE marketplace_listing_projection (
    chain_id BIGINT NOT NULL, 
    marketplace_address VARCHAR(42) NOT NULL, 
    listing_id VARCHAR(78) NOT NULL, 
    seller VARCHAR(42) NOT NULL, 
    type_id VARCHAR(78) NOT NULL, 
    amount VARCHAR(78) NOT NULL, 
    price_per_unit VARCHAR(78) NOT NULL, 
    payment_token VARCHAR(42) NOT NULL, 
    active BOOLEAN NOT NULL, 
    listed_at BIGINT NOT NULL, 
    PRIMARY KEY (chain_id, marketplace_address, listing_id)
);`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE marketplace_listing_projection;`);
    await queryRunner.query(`DROP TABLE marketplace_projection_checkpoint;`);
  }
}
