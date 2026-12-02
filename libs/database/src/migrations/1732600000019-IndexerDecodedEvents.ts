import { MigrationInterface, QueryRunner } from 'typeorm';

const legacyNames =
  "'CouponTransfer', 'PointTransfer', 'CouponRedeemed', 'UNKNOWN'";

export class IndexerDecodedEvents1732600000019 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE chain_event
        ADD COLUMN decode_status VARCHAR(16) NOT NULL DEFAULT 'UNPROCESSED',
        ADD CONSTRAINT ck_chain_event_decode_status CHECK (
          decode_status = 'UNPROCESSED'
          OR (decode_status = 'DECODED' AND event_name <> 'UNKNOWN' AND args IS NOT NULL)
          OR (decode_status IN ('UNKNOWN', 'MALFORMED') AND event_name = 'UNKNOWN' AND args IS NULL)
        ),
        DROP CONSTRAINT ck_chain_event_name_enum,
        ADD CONSTRAINT ck_chain_event_name_enum CHECK (event_name IN (
          ${legacyNames},
          'AddressRemovedFromWhitelist', 'AddressWhitelisted', 'Approval', 'ApprovalForAll',
          'Burn', 'CouponDelisted', 'CouponListed', 'CouponMinted', 'CouponRefunded',
          'CouponSold', 'CouponTypeCreated', 'ExpiredEscrowReleased', 'ForceTransfer',
          'FundsLocked', 'FundsReleased', 'FundsReturned', 'Initialized',
          'MarketplaceCouponRedeemed', 'MarketplaceUpdated', 'Mint', 'OwnershipTransferred',
          'PriceUpdated', 'RedeemCodeUsed', 'RoleAdminChanged', 'RoleGranted', 'RoleRevoked',
          'Transfer', 'TransferBatch', 'TransferSingle', 'Upgraded', 'URI'
        ))
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE chain_event
        DROP CONSTRAINT ck_chain_event_name_enum,
        ADD CONSTRAINT ck_chain_event_name_enum CHECK (event_name IN (${legacyNames})),
        DROP COLUMN decode_status
    `);
  }
}
