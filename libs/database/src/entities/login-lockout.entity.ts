import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'login_lockout' })
export class LoginLockoutEntity {
  @PrimaryColumn({ name: 'identifier_hash', type: 'varchar', length: 66 })
  identifierHash: string;

  @Column({ name: 'locked_until', type: 'timestamptz' })
  lockedUntil: Date;

  @Column({ name: 'attempt_count', type: 'integer' })
  attemptCount: number;

  @Column({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
