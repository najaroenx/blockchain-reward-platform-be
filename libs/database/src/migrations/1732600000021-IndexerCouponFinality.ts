import { MigrationInterface, QueryRunner } from 'typeorm';

export class IndexerCouponFinality1732600000021 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE FUNCTION f_event_finality_requires_policy() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF f_finality_depth(transaction_timestamp()) IS NULL THEN
          RAISE EXCEPTION 'cannot finalize a chain event without an effective finality policy'
            USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_event_finality_requires_policy';
        END IF;
        RETURN NEW;
      END $$;

      CREATE TRIGGER trg_event_finality_requires_policy
      BEFORE UPDATE OF finalized_at ON chain_event
      FOR EACH ROW WHEN (NEW.finalized_at IS NOT NULL AND NEW.finalized_at IS DISTINCT FROM OLD.finalized_at)
      EXECUTE FUNCTION f_event_finality_requires_policy();

      CREATE FUNCTION f_finalize_coupon_type_operations(p_limit integer)
      RETURNS integer LANGUAGE plpgsql AS $$
      DECLARE candidate record; n integer := 0;
      BEGIN
        PERFORM pg_advisory_xact_lock(hashtext('indexer'));
        FOR candidate IN
          SELECT op.id AS operation_id, s.id AS step_id, t.id AS coupon_id,
                 e.id AS event_id, e.tx_hash, e.block_number, e.finalized_at
          FROM operation op
          JOIN operation_step s ON s.operation_id = op.id
          JOIN coupon_type_chain c ON c.coupon_type_id = op.subject_id
          JOIN coupon_type t ON t.id = c.coupon_type_id
          JOIN chain_event e ON e.operation_id = op.id AND e.tx_hash = s.tx_hash
            AND e.address = c.contract_address AND e.block_number = c.deployed_block
          WHERE op.kind = 'COUPON_TYPE_CREATE' AND op.status = 'CONFIRMED'
            AND s.name = 'createCouponType' AND s.status = 'CONFIRMED'
            AND NOT EXISTS (
              SELECT 1 FROM operation_step other
              WHERE other.operation_id = op.id AND other.id <> s.id
            )
            AND c.deployed_tx_hash = s.tx_hash AND t.status IN ('REQUESTED', 'LIVE')
            AND e.event_name = 'CouponTypeCreated' AND e.decode_status = 'DECODED'
            AND e.applied_at IS NOT NULL AND e.orphaned_at IS NULL AND e.finalized_at IS NOT NULL
          ORDER BY e.block_number, e.log_index LIMIT p_limit
          FOR UPDATE OF op, s, t
        LOOP
          UPDATE operation_step SET status = 'FINALIZED', finalized_at = candidate.finalized_at
           WHERE id = candidate.step_id;
          UPDATE coupon_type SET status = 'LIVE', live_at = candidate.finalized_at
           WHERE id = candidate.coupon_id AND status = 'REQUESTED';

          PERFORM set_config('app.operation_actor', 'SYSTEM', true);
          PERFORM set_config('app.operation_event_tx_hash', candidate.tx_hash, true);
          PERFORM set_config('app.operation_event_metadata', json_build_object(
            'chainEventId', candidate.event_id, 'blockNumber', candidate.block_number::text
          )::text, true);
          UPDATE operation SET status = 'FINALIZED', finalized_at = candidate.finalized_at
           WHERE id = candidate.operation_id;
          n := n + 1;
        END LOOP;
        RETURN n;
      END $$;
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP FUNCTION f_finalize_coupon_type_operations(integer);
      DROP TRIGGER trg_event_finality_requires_policy ON chain_event;
      DROP FUNCTION f_event_finality_requires_policy();
    `);
  }
}
