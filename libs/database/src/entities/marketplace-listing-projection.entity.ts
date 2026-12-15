import { Column, Entity, PrimaryColumn } from 'typeorm';

/**
 * listing_id/type_id/amount/price_per_unit stay VARCHAR(78) decimal strings
 * (not numeric columns) to retain full uint256 precision, same as the
 * legacy-python model this was ported from.
 */
@Entity({ name: 'marketplace_listing_projection' })
export class MarketplaceListingProjectionEntity {
  @PrimaryColumn({ name: 'chain_id', type: 'bigint' })
  chainId: string;

  @PrimaryColumn({ name: 'marketplace_address', type: 'varchar', length: 42 })
  marketplaceAddress: string;

  @PrimaryColumn({ name: 'listing_id', type: 'varchar', length: 78 })
  listingId: string;

  @Column({ name: 'seller', type: 'varchar', length: 42 })
  seller: string;

  @Column({ name: 'type_id', type: 'varchar', length: 78 })
  typeId: string;

  @Column({ name: 'amount', type: 'varchar', length: 78 })
  amount: string;

  @Column({ name: 'price_per_unit', type: 'varchar', length: 78 })
  pricePerUnit: string;

  @Column({ name: 'payment_token', type: 'varchar', length: 42 })
  paymentToken: string;

  @Column({ name: 'active', type: 'boolean' })
  active: boolean;

  @Column({ name: 'listed_at', type: 'bigint' })
  listedAt: string;

  @Column({
    name: 'coupon_expires_at',
    type: 'numeric',
    precision: 78,
    scale: 0,
    nullable: true,
  })
  couponExpiresAt: string | null;
}
