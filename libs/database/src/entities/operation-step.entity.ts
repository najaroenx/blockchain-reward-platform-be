import { Column, Entity, PrimaryColumn } from 'typeorm';

/**
 * `ck_rawtx_before_broadcast` forbids any status but PENDING without
 * `rawTx` set, and `uq_signer_nonce`/`uq_step_txhash` (migration
 * 1732600000003) are partial unique indexes the DB enforces — this entity
 * only declares the columns, not those constraints.
 */
@Entity({ name: 'operation_step' })
export class OperationStepEntity {
  @PrimaryColumn({ type: 'text' })
  id: string;

  @Column({ name: 'operation_id', type: 'text' })
  operationId: string;

  @Column({ name: 'step_index', type: 'integer' })
  stepIndex: number;

  @Column({ type: 'text' })
  name: string;

  @Column({ name: 'recipient_count', type: 'integer', default: 1 })
  recipientCount: number;

  @Column({
    name: 'signer_address',
    type: 'varchar',
    length: 42,
    nullable: true,
  })
  signerAddress: string | null;

  /** bigint — TypeORM returns this as a string to avoid JS number precision loss. */
  @Column({ type: 'bigint', nullable: true })
  nonce: string | null;

  @Column({ name: 'raw_tx', type: 'bytea', nullable: true })
  rawTx: Buffer | null;

  @Column({ name: 'tx_hash', type: 'varchar', length: 66, nullable: true })
  txHash: string | null;

  @Column({ type: 'varchar', length: 40, default: 'PENDING' })
  status: string;

  @Column({ name: 'submitted_at', type: 'timestamptz', nullable: true })
  submittedAt: Date | null;

  @Column({ name: 'confirmed_at', type: 'timestamptz', nullable: true })
  confirmedAt: Date | null;

  @Column({ name: 'finalized_at', type: 'timestamptz', nullable: true })
  finalizedAt: Date | null;

  @Column({ name: 'mint_count', type: 'integer', nullable: true, default: 1 })
  mintCount: number | null;
}
