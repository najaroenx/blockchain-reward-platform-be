import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'listing_item' })
export class ListingItemEntity {
  @PrimaryColumn({ type: 'text' })
  id: string;

  @Column({ name: 'listing_id', type: 'text' })
  listingId: string;

  @Column({ name: 'coupon_code_id', type: 'text' })
  couponCodeId: string;
}
