import { Column, Entity, PrimaryColumn } from 'typeorm';

/** `uq_wallet_owner (owner_kind, owner_id)` — one wallet per owner. No column stores a private key (RFD 4 L6). */
@Entity({ name: 'wallet' })
export class WalletEntity {
  @PrimaryColumn({ type: 'text' })
  id: string;

  @Column({ type: 'varchar', length: 42 })
  address: string;

  @Column({ name: 'key_ref', type: 'text' })
  keyRef: string;

  @Column({ name: 'owner_kind', type: 'varchar', length: 40 })
  ownerKind: 'MERCHANT' | 'CUSTOMER' | 'PLATFORM';

  @Column({ name: 'owner_id', type: 'text' })
  ownerId: string;

  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @Column({ name: 'kms_key_ref', type: 'text', nullable: true })
  kmsKeyRef: string | null;

  @Column({ type: 'varchar', length: 40, default: 'REQUESTED' })
  status: string;

  @Column({ name: 'live_at', type: 'timestamptz', nullable: true })
  liveAt: Date | null;
}
