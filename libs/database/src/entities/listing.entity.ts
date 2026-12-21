import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'listing' })
export class ListingEntity {
  @PrimaryColumn({ type: 'text' })
  id: string;

  @Column({ name: 'seller_kind', type: 'varchar', length: 40 })
  sellerKind: string;

  @Column({ name: 'seller_id', type: 'text' })
  sellerId: string;

  @Column({ name: 'coupon_type_id', type: 'text' })
  couponTypeId: string;

  @Column({ name: 'unit_price', type: 'varchar', length: 78 })
  unitPrice: string;

  @Column({ type: 'integer' })
  quantity: number;

  @Column({ type: 'varchar', length: 40, default: 'PENDING' })
  status: string;

  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @Column({ name: 'active_at', type: 'timestamptz', nullable: true })
  activeAt: Date | null;

  @Column({ name: 'closed_at', type: 'timestamptz', nullable: true })
  closedAt: Date | null;
}
