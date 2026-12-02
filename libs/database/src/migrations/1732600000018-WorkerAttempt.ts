import { MigrationInterface, QueryRunner } from 'typeorm';

export class WorkerAttempt1732600000018 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE worker_attempt (
      id TEXT PRIMARY KEY,
      outbox_id TEXT NOT NULL REFERENCES outbox (id) ON DELETE CASCADE,
      attempt_no INTEGER NOT NULL,
      worker_id TEXT NOT NULL,
      started_at TIMESTAMPTZ DEFAULT now() NOT NULL,
      lease_until TIMESTAMPTZ NOT NULL,
      finished_at TIMESTAMPTZ,
      outcome VARCHAR(16),
      retry_at TIMESTAMPTZ,
      error_type VARCHAR(64),
      CONSTRAINT uq_worker_attempt_number UNIQUE (outbox_id, attempt_no),
      CONSTRAINT ck_worker_attempt_number CHECK (attempt_no > 0),
      CONSTRAINT ck_worker_attempt_outcome CHECK (outcome IN ('SUCCEEDED', 'RETRY')),
      CONSTRAINT ck_worker_attempt_completion CHECK ((finished_at IS NULL) = (outcome IS NULL)),
      CONSTRAINT ck_worker_attempt_retry CHECK (
        COALESCE(outcome = 'RETRY', false) = (retry_at IS NOT NULL AND error_type IS NOT NULL)
        AND (retry_at IS NULL) = (error_type IS NULL)
      )
    )`);
    await queryRunner.query(`CREATE UNIQUE INDEX uq_worker_attempt_active
      ON worker_attempt (outbox_id) WHERE finished_at IS NULL`);
    await queryRunner.query(`CREATE INDEX ix_worker_outbox_pending
      ON outbox (created_at, id) WHERE sent_at IS NULL`);
    await queryRunner.query(`CREATE FUNCTION f_worker_retry_event() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE operation_key text; current_status text; next_seq integer;
      BEGIN
        SELECT operation.id, operation.status INTO STRICT operation_key, current_status
          FROM operation JOIN outbox ON outbox.operation_id = operation.id
         WHERE outbox.id = NEW.outbox_id FOR UPDATE OF operation;
        SELECT coalesce(max(seq), 0) + 1 INTO next_seq FROM operation_event WHERE operation_id = operation_key;
        INSERT INTO operation_event (id, operation_id, seq, from_status, to_status, metadata)
        VALUES (operation_key || '#' || next_seq, operation_key, next_seq, current_status,
                current_status, json_build_object('event', 'WORKER_RETRY', 'outbox_id', NEW.outbox_id,
                  'attempt', NEW.attempt_no, 'error_type', NEW.error_type, 'retry_at', NEW.retry_at));
        RETURN NULL;
      END $$`);
    await queryRunner.query(`CREATE TRIGGER trg_worker_retry_event
      AFTER UPDATE OF outcome ON worker_attempt
      FOR EACH ROW WHEN (OLD.outcome IS NULL AND NEW.outcome = 'RETRY')
      EXECUTE FUNCTION f_worker_retry_event()`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'DROP TRIGGER trg_worker_retry_event ON worker_attempt',
    );
    await queryRunner.query('DROP FUNCTION f_worker_retry_event()');
    await queryRunner.query('DROP INDEX ix_worker_outbox_pending');
    await queryRunner.query('DROP TABLE worker_attempt');
  }
}
