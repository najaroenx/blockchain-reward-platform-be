import { Column, Entity, PrimaryColumn } from 'typeorm';

/** `ck_outbox_topic_version` requires `topic` to end in `.v<N>` (migration 1732600000003). */
@Entity({ name: 'outbox' })
export class OutboxEntity {
  @PrimaryColumn({ type: 'text' })
  id: string;

  @Column({ name: 'operation_id', type: 'text' })
  operationId: string;

  @Column({ type: 'text' })
  topic: string;

  @Column({ type: 'json' })
  payload: Record<string, unknown>;

  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @Column({ name: 'sent_at', type: 'timestamptz', nullable: true })
  sentAt: Date | null;
}
