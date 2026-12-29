import { MigrationInterface, QueryRunner } from 'typeorm';

const previousEvents = `
          'CouponTransfer', 'PointTransfer', 'CouponRedeemed', 'UNKNOWN',
          'AddressRemovedFromWhitelist', 'AddressWhitelisted', 'Approval', 'ApprovalForAll',
          'Burn', 'CouponDelisted', 'CouponListed', 'CouponMinted', 'CouponRefunded',
          'CouponSold', 'CouponTypeCreated', 'ExpiredEscrowReleased', 'ForceTransfer',
          'FundsLocked', 'FundsReleased', 'FundsReturned', 'Initialized',
          'MarketplaceCouponRedeemed', 'MarketplaceUpdated', 'Mint', 'OwnershipTransferred',
          'PriceUpdated', 'RedeemCodeUsed', 'RoleAdminChanged', 'RoleGranted', 'RoleRevoked',
          'Transfer', 'TransferBatch', 'TransferSingle', 'Upgraded', 'URI'`;

export class PointTokenEvents1732600000041 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE chain_event
        DROP CONSTRAINT ck_chain_event_name_enum,
        ADD CONSTRAINT ck_chain_event_name_enum CHECK (event_name IN (
          ${previousEvents}, 'TokenDeployed', 'BusinessConfigured'
        ))
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE chain_event
        DROP CONSTRAINT ck_chain_event_name_enum,
        ADD CONSTRAINT ck_chain_event_name_enum CHECK (event_name IN (${previousEvents}))
    `);
  }
}
