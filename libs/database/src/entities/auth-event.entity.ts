import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'auth_event' })
export class AuthEventEntity {
  @PrimaryColumn({ type: 'text' })
  id: string;

  @Column({ name: 'subject_kind', type: 'varchar', length: 40, nullable: true })
  subjectKind: string | null;

  @Column({ name: 'subject_id', type: 'text', nullable: true })
  subjectId: string | null;

  @Column({ type: 'text' })
  kind: string;

  @Column({ name: 'session_id', type: 'text', nullable: true })
  sessionId: string | null;

  @Column({ name: 'ip_hash', type: 'bytea', nullable: true })
  ipHash: Buffer | null;

  /** DB column is named `metadata`; mapped to `eventMetadata` for consistency with legacy-python. */
  @Column({ name: 'metadata', type: 'json' })
  eventMetadata: Record<string, unknown>;

  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
