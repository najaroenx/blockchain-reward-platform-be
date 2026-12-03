import { Column, Entity, PrimaryColumn } from 'typeorm';

/** identifier_hash/ip_hash here are hex strings ("0x" + 64 hex chars), not raw bytes. */
@Entity({ name: 'login_attempt' })
export class LoginAttemptEntity {
  @PrimaryColumn({ type: 'text' })
  id: string;

  @Column({ name: 'identifier_hash', type: 'varchar', length: 66 })
  identifierHash: string;

  @Column({ name: 'ip_hash', type: 'varchar', length: 66 })
  ipHash: string;

  @Column({ type: 'boolean' })
  succeeded: boolean;

  @Column({ name: 'failure_code', type: 'text', nullable: true })
  failureCode: string | null;

  @Column({ name: 'counts_for_lockout', type: 'boolean', default: false })
  countsForLockout: boolean;

  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
