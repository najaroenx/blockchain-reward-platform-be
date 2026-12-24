import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'reservation' })
export class ReservationEntity {
  @PrimaryColumn({ type: 'text' })
  id: string;

  @Column({ name: 'operation_id', type: 'text' })
  operationId: string;

  @Column({ name: 'subject_type', type: 'varchar', length: 40 })
  subjectType: string;

  @Column({ name: 'subject_id', type: 'text' })
  subjectId: string;

  @Column({ type: 'varchar', length: 78 })
  amount: string;

  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @Column({ name: 'released_at', type: 'timestamptz', nullable: true })
  releasedAt: Date | null;
}
