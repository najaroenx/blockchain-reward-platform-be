import { Column, Entity, PrimaryColumn } from 'typeorm';

/**
 * `uq_session_parent` (migration 1732600000002) is what actually enforces
 * "a session rotates into exactly one child" — a unique partial index on
 * parent_id, not anything this entity or its repository checks itself.
 */
@Entity({ name: 'auth_session' })
export class AuthSessionEntity {
  @PrimaryColumn({ type: 'text' })
  id: string;

  @Column({ name: 'subject_kind', type: 'varchar', length: 40 })
  subjectKind: string;

  @Column({ name: 'platform_admin_id', type: 'text', nullable: true })
  platformAdminId: string | null;

  /** Plain FK column, no relation. */
  @Column({ name: 'merchant_admin_id', type: 'text', nullable: true })
  merchantAdminId: string | null;

  /** Plain FK column, no relation — `customer` is an unclaimed table. */
  @Column({ name: 'customer_id', type: 'text', nullable: true })
  customerId: string | null;

  @Column({ name: 'family_id', type: 'text' })
  familyId: string;

  @Column({
    name: 'refresh_token_hash',
    type: 'varchar',
    length: 66,
    unique: true,
  })
  refreshTokenHash: string;

  @Column({ name: 'parent_id', type: 'text', nullable: true })
  parentId: string | null;

  @Column({ name: 'user_agent_hash', type: 'bytea', nullable: true })
  userAgentHash: Buffer | null;

  @Column({ name: 'ip_hash', type: 'bytea', nullable: true })
  ipHash: Buffer | null;

  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @Column({ name: 'expires_at', type: 'timestamptz' })
  expiresAt: Date;

  @Column({ name: 'used_at', type: 'timestamptz', nullable: true })
  usedAt: Date | null;

  @Column({ name: 'revoked_at', type: 'timestamptz', nullable: true })
  revokedAt: Date | null;

  @Column({
    name: 'revoked_reason',
    type: 'varchar',
    length: 40,
    nullable: true,
  })
  revokedReason: string | null;
}
