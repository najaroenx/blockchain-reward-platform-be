import { Column, Entity, PrimaryColumn } from 'typeorm';

/** `uq_provision_inflight` (migration 1732600000003) limits one in-flight MERCHANT_PROVISION per `subject_id` — not modeled as a TypeORM constraint, enforced by the DB. */
@Entity({ name: 'operation' })
export class OperationEntity {
  @PrimaryColumn({ type: 'text' })
  id: string;

  @Column({ name: 'actor_scope', type: 'text' })
  actorScope: string;

  @Column({ type: 'varchar', length: 40 })
  kind: string;

  @Column({ type: 'varchar', length: 40, default: 'PENDING' })
  status: string;

  @Column({ name: 'subject_id', type: 'text', nullable: true })
  subjectId: string | null;

  @Column({ type: 'json' })
  payload: Record<string, unknown>;

  @Column({ name: 'error_note', type: 'text', nullable: true })
  errorNote: string | null;

  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @Column({ name: 'finalized_at', type: 'timestamptz', nullable: true })
  finalizedAt: Date | null;
}
