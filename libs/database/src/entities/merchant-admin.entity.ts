import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'merchant_admin' })
export class MerchantAdminEntity {
  @PrimaryColumn({ type: 'text' })
  id: string;

  /** Plain FK column, no relation — `merchant` has no @Entity yet (unclaimed table). */
  @Column({ name: 'merchant_id', type: 'text' })
  merchantId: string;

  @Column({ type: 'text' })
  email: string;

  @Column({ name: 'email_normalized', type: 'text', unique: true })
  emailNormalized: string;

  @Column({ name: 'password_hash', type: 'text' })
  passwordHash: string;

  @Column({ name: 'display_name', type: 'text' })
  displayName: string;

  @Column({ name: 'disabled_at', type: 'timestamptz', nullable: true })
  disabledAt: Date | null;

  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @Column({ name: 'last_login_at', type: 'timestamptz', nullable: true })
  lastLoginAt: Date | null;
}
