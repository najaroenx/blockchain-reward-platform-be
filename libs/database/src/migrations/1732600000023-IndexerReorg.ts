import { MigrationInterface, QueryRunner } from 'typeorm';

export class IndexerReorg1732600000023 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE indexer_cursor ADD COLUMN review_reorg_id text REFERENCES reorg_log (id);
      ALTER TABLE reorg_log ALTER COLUMN finality_depth DROP NOT NULL;
      ALTER TABLE chain_event DROP CONSTRAINT uq_chain_event;
      CREATE UNIQUE INDEX uq_chain_event ON chain_event (tx_hash, log_index)
        WHERE orphaned_at IS NULL;

      CREATE FUNCTION f_indexer_review_guard() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.review_reorg_id IS NOT NULL AND
           (NEW.last_block, NEW.last_block_hash) IS DISTINCT FROM (OLD.last_block, OLD.last_block_hash) THEN
          RAISE EXCEPTION 'Indexer is paused by reorg %', OLD.review_reorg_id
            USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_indexer_review_guard';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER trg_indexer_review_guard
        BEFORE UPDATE OF last_block, last_block_hash ON indexer_cursor
        FOR EACH ROW EXECUTE FUNCTION f_indexer_review_guard();

      CREATE FUNCTION f_reorg_affected_steps(p_fork bigint)
      RETURNS SETOF operation_step LANGUAGE sql STABLE AS $$
        SELECT s.* FROM operation_step s
        WHERE EXISTS (
          SELECT 1 FROM chain_event e WHERE e.tx_hash = s.tx_hash
            AND e.block_number >= p_fork AND e.orphaned_at IS NULL
        )
      $$;

      CREATE FUNCTION f_reorg_review_reason(p_fork bigint, p_depth bigint, p_limit integer)
      RETURNS text LANGUAGE sql STABLE AS $$
        SELECT CASE
          WHEN EXISTS (
            SELECT 1 FROM chain_event WHERE block_number >= p_fork
              AND orphaned_at IS NULL AND finalized_at IS NOT NULL
          ) THEN 'final events in the orphaned range'
          WHEN EXISTS (
            SELECT 1 FROM f_reorg_affected_steps(p_fork) s
            JOIN operation op ON op.id = s.operation_id
            LEFT JOIN coupon_type t ON op.kind = 'COUPON_TYPE_CREATE' AND t.id = op.subject_id
            WHERE s.status = 'FINALIZED' OR op.status = 'FINALIZED' OR t.status IN ('LIVE', 'RETIRED')
          ) THEN 'finalized operation or published coupon in the orphaned range'
          WHEN p_limit IS NULL THEN 'no effective finality policy'
          WHEN p_depth > p_limit THEN 'fork is deeper than the finality policy'
          WHEN p_fork <= (SELECT min(block_number) FROM raw_block WHERE orphaned_at IS NULL)
            THEN 'fork crosses the indexed deployment anchor'
        END
      $$;

      DROP TRIGGER trg_reorg_log_facts ON reorg_log;
      ALTER FUNCTION f_reorg_log_facts() RENAME TO f_reorg_log_facts_before_runtime;
      CREATE FUNCTION f_reorg_log_facts() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE v_tip bigint; v_n integer; v_events integer; v_reason text;
      BEGIN
        IF TG_OP <> 'INSERT' THEN
          RAISE EXCEPTION 'reorg log % is append-only', OLD.id
            USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_reorg_log_append_only';
        END IF;
        IF NEW.depth IS DISTINCT FROM NEW.old_tip - NEW.fork_block + 1 OR NEW.fork_block < 1 THEN
          RETURN NEW;
        END IF;

        NEW.detected_at := now();
        SELECT last_block INTO v_tip FROM indexer_cursor WHERE id = 'main';
        v_n := f_finality_depth(now());
        SELECT count(*) INTO v_events FROM chain_event
          WHERE block_number >= NEW.fork_block AND orphaned_at IS NULL;
        IF NEW.old_tip IS DISTINCT FROM v_tip OR NEW.finality_depth IS DISTINCT FROM v_n
           OR NEW.orphaned_events <> v_events THEN
          RAISE EXCEPTION 'reorg log % does not match the cursor, policy or affected events', NEW.id
            USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_reorg_log_facts';
        END IF;
        v_reason := f_reorg_review_reason(NEW.fork_block, NEW.depth, v_n);
        IF NEW.outcome IS DISTINCT FROM
           (CASE WHEN v_reason IS NULL THEN 'ROLLED_BACK' ELSE 'MANUAL_REVIEW' END) THEN
          RAISE EXCEPTION 'reorg log % has an invalid outcome for the affected range', NEW.id
            USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_reorg_outcome_matches_depth';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER trg_reorg_log_facts BEFORE INSERT OR UPDATE OR DELETE ON reorg_log
        FOR EACH ROW EXECUTE FUNCTION f_reorg_log_facts();

      CREATE OR REPLACE FUNCTION f_watermark_monotonic() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.last_block < OLD.last_block AND NOT EXISTS (
          SELECT 1 FROM reorg_log r JOIN indexer_cursor c ON c.id = 'main'
          WHERE r.detected_at = now() AND r.outcome = 'ROLLED_BACK'
            AND NEW.last_block = r.fork_block - 1 AND NEW.last_block = c.last_block
        ) THEN
          RAISE EXCEPTION 'projection watermark cannot move back from % to %', OLD.last_block, NEW.last_block
            USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_watermark_monotonic';
        END IF;
        RETURN NEW;
      END $$;

      ALTER FUNCTION f_handle_reorg(bigint, text) RENAME TO f_handle_reorg_before_runtime;
      CREATE FUNCTION f_handle_reorg(p_fork_block bigint, p_owner text) RETURNS text LANGUAGE plpgsql AS $$
      DECLARE
        c indexer_cursor; ancestor raw_block; affected record; v_n integer;
        v_id text; v_events integer; v_reason text;
      BEGIN
        PERFORM pg_advisory_xact_lock(hashtext('indexer'));
        SELECT * INTO c FROM indexer_cursor WHERE id = 'main' FOR UPDATE;
        IF NOT FOUND OR c.lease_owner IS DISTINCT FROM p_owner OR c.lease_until <= clock_timestamp()
           OR p_owner IS DISTINCT FROM f_indexer_owner() THEN
          RAISE EXCEPTION 'a reorg requires the current Indexer lease'
            USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_cursor_needs_lease';
        END IF;
        IF c.review_reorg_id IS NOT NULL THEN RETURN c.review_reorg_id; END IF;
        IF p_fork_block < 1 OR p_fork_block > c.last_block THEN
          RAISE EXCEPTION 'fork block % is not within the indexed chain', p_fork_block
            USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_reorg_log_facts';
        END IF;

        v_n := f_finality_depth(now());
        SELECT count(*) INTO v_events FROM chain_event
          WHERE block_number >= p_fork_block AND orphaned_at IS NULL;
        v_reason := f_reorg_review_reason(p_fork_block, c.last_block - p_fork_block + 1, v_n);
        v_id := 'rg_' || p_fork_block || '_' || to_char(clock_timestamp(), 'YYYYMMDDHH24MISSUS');
        INSERT INTO reorg_log (id, fork_block, old_tip, depth, finality_depth, orphaned_events, outcome, note)
        VALUES (v_id, p_fork_block, c.last_block, c.last_block - p_fork_block + 1, v_n, v_events,
          CASE WHEN v_reason IS NULL THEN 'ROLLED_BACK' ELSE 'MANUAL_REVIEW' END, v_reason);
        IF v_reason IS NOT NULL THEN RETURN v_id; END IF;

        SELECT * INTO STRICT ancestor FROM raw_block
          WHERE block_number = p_fork_block - 1 AND orphaned_at IS NULL;

        DELETE FROM coupon_type_chain ctc USING chain_event e, operation op
          WHERE e.orphaned_at IS NULL AND e.applied_at IS NOT NULL AND e.block_number >= p_fork_block
            AND e.event_name = 'CouponTypeCreated' AND e.decode_status = 'DECODED'
            AND e.operation_id = op.id AND op.kind = 'COUPON_TYPE_CREATE'
            AND ctc.coupon_type_id = op.subject_id AND ctc.deployed_tx_hash = e.tx_hash
            AND ctc.deployed_block = e.block_number;

        UPDATE operation_step s SET status = 'ORPHANED', confirmed_at = NULL
          FROM f_reorg_affected_steps(p_fork_block) a
          WHERE a.id = s.id AND s.status IN ('SUBMITTED', 'CONFIRMED');
        FOR affected IN
          SELECT DISTINCT ON (s.operation_id) s.operation_id, s.tx_hash
          FROM f_reorg_affected_steps(p_fork_block) s
          JOIN operation op ON op.id = s.operation_id
          WHERE op.status IN ('SUBMITTED', 'CONFIRMED')
          ORDER BY s.operation_id, s.step_index
        LOOP
          PERFORM set_config('app.operation_actor', 'SYSTEM', true);
          PERFORM set_config('app.operation_event_tx_hash', affected.tx_hash, true);
          PERFORM set_config('app.operation_event_metadata',
            json_build_object('reorgId', v_id, 'forkBlock', p_fork_block::text)::text, true);
          UPDATE operation SET status = 'ORPHANED' WHERE id = affected.operation_id;
        END LOOP;

        UPDATE chain_event SET applied_at = NULL, orphaned_at = now()
          WHERE block_number >= p_fork_block AND orphaned_at IS NULL;
        UPDATE raw_block SET orphaned_at = now()
          WHERE block_number >= p_fork_block AND orphaned_at IS NULL;
        UPDATE indexer_cursor SET last_block = ancestor.block_number,
          last_block_hash = ancestor.block_hash, updated_at = now() WHERE id = 'main';
        UPDATE projection_watermark SET last_block = ancestor.block_number,
          last_block_at = ancestor.timestamp, updated_at = now() WHERE last_block > ancestor.block_number;
        PERFORM f_replay_projection_range(0, ancestor.block_number);
        RETURN v_id;
      END $$;

      ALTER FUNCTION f_apply_event(text) RENAME TO f_apply_event_before_reorg;
      ALTER FUNCTION f_apply_decoded_pending(integer) RENAME TO f_apply_decoded_pending_before_reorg;

      CREATE FUNCTION f_apply_event(p_event_id text) RETURNS boolean LANGUAGE plpgsql AS $$
      DECLARE
        e chain_event; target record;
        resubmitted_operation operation; resubmitted_step operation_step;
      BEGIN
        PERFORM pg_advisory_xact_lock(hashtext('indexer'));
        SELECT * INTO e FROM chain_event WHERE id = p_event_id FOR UPDATE;
        IF NOT FOUND THEN
          PERFORM f_apply_fail(p_event_id, 'apply_unknown_event', 'no such chain_event');
        END IF;
        IF e.applied_at IS NOT NULL OR e.orphaned_at IS NOT NULL THEN
          RETURN false;
        END IF;
        IF e.decode_status <> 'DECODED' THEN
          RETURN f_apply_legacy_event(p_event_id);
        END IF;
        IF NOT EXISTS (
          SELECT 1 FROM indexer_cursor c WHERE c.id = 'main' AND c.contract_address = e.address
        ) THEN
          RETURN false;
        END IF;

        -- Worker records the tx hash before broadcast. Lock and recheck its step
        -- so a log read before the Worker commits SUBMITTED stays eligible.
        SELECT op AS operation_row, s AS step_row, op.kind, op.status, s.status AS step_status
          INTO target
          FROM operation_step s JOIN operation op ON op.id = s.operation_id
         WHERE s.tx_hash = e.tx_hash
         FOR UPDATE OF op, s;
        IF NOT FOUND THEN RETURN false; END IF;
        IF e.event_name = 'CouponTypeCreated'
           AND e.topic0 = '0x20807f413b6c23dbfdf1ad0a1faacac48f2e0b6a025672f2d37c4d70e1c586df'
           AND target.kind = 'COUPON_TYPE_CREATE' AND target.status = 'ORPHANED'
           AND target.step_status = 'ORPHANED' AND (target.step_row).name = 'createCouponType' THEN
          UPDATE operation_step SET status = 'SUBMITTED', submitted_at = now()
            WHERE id = (target.step_row).id RETURNING * INTO resubmitted_step;
          PERFORM set_config('app.operation_actor', 'SYSTEM', true);
          PERFORM set_config('app.operation_event_tx_hash', e.tx_hash, true);
          PERFORM set_config('app.operation_event_metadata', json_build_object(
            'chainEventId', e.id, 'blockNumber', e.block_number::text
          )::text, true);
          UPDATE operation SET status = 'SUBMITTED' WHERE id = (target.operation_row).id
            RETURNING * INTO resubmitted_operation;
          RETURN f_project_coupon_type_created(e, resubmitted_operation, resubmitted_step);
        END IF;
        IF target.status NOT IN ('SUBMITTED', 'CONFIRMED', 'FINALIZED')
          OR target.step_status NOT IN ('SUBMITTED', 'CONFIRMED', 'FINALIZED') THEN
          RETURN false;
        END IF;

        CASE target.kind
          WHEN 'COUPON_TYPE_CREATE' THEN
            RETURN f_project_coupon_type_created(e, target.operation_row, target.step_row);
          WHEN 'MERCHANT_PROVISION', 'CUSTOMER_PROVISION', 'POINT_TYPE_CREATE',
               'POINT_TRANSFER', 'COUPON_ISSUE', 'COUPON_REDEEM', 'LISTING_CREATE',
               'LISTING_DELETE', 'LISTING_BUY', 'THB_MINT' THEN
            PERFORM f_apply_fail(e.id, 'projector_unsupported_' || lower(target.kind),
              'No verified projector for ' || target.kind);
          ELSE
            PERFORM f_apply_fail(e.id, 'projector_unknown_operation_kind',
              'Unknown operation kind ' || target.kind);
        END CASE;
        RETURN false;
      END $$;

      CREATE FUNCTION f_apply_decoded_pending(p_limit integer) RETURNS integer LANGUAGE plpgsql AS $$
      DECLARE pending record; n integer := 0;
      BEGIN
        PERFORM pg_advisory_xact_lock(hashtext('indexer'));
        FOR pending IN
          SELECT e.id FROM chain_event e
          WHERE e.applied_at IS NULL AND e.orphaned_at IS NULL
          AND (
            e.decode_status IN ('UNKNOWN', 'MALFORMED')
            OR (
              e.decode_status = 'DECODED'
              AND EXISTS (
                SELECT 1 FROM operation_step s JOIN operation op ON op.id = s.operation_id
                WHERE s.tx_hash = e.tx_hash
                  AND (
                    (s.status IN ('SUBMITTED', 'CONFIRMED', 'FINALIZED')
                      AND op.status IN ('SUBMITTED', 'CONFIRMED', 'FINALIZED')
                      AND (op.kind <> 'COUPON_TYPE_CREATE' OR e.event_name = 'CouponTypeCreated'))
                    OR (s.status = 'ORPHANED' AND op.status = 'ORPHANED'
                      AND op.kind = 'COUPON_TYPE_CREATE' AND e.event_name = 'CouponTypeCreated')
                  )
              )
            )
          )
          ORDER BY e.block_number, e.log_index LIMIT p_limit
        LOOP
          IF f_apply_event(pending.id) THEN
            n := n + 1;
          END IF;
        END LOOP;
        RETURN n;
      END $$;
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP FUNCTION f_apply_decoded_pending(integer);
      ALTER FUNCTION f_apply_decoded_pending_before_reorg(integer) RENAME TO f_apply_decoded_pending;
      DROP FUNCTION f_apply_event(text);
      ALTER FUNCTION f_apply_event_before_reorg(text) RENAME TO f_apply_event;

      DROP FUNCTION f_handle_reorg(bigint, text);
      ALTER FUNCTION f_handle_reorg_before_runtime(bigint, text) RENAME TO f_handle_reorg;
      CREATE OR REPLACE FUNCTION f_watermark_monotonic() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.last_block < OLD.last_block THEN
          RAISE EXCEPTION 'projection watermark cannot move back from % to %', OLD.last_block, NEW.last_block
            USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_watermark_monotonic';
        END IF;
        RETURN NEW;
      END $$;
      DROP TRIGGER trg_reorg_log_facts ON reorg_log;
      DROP FUNCTION f_reorg_log_facts();
      ALTER FUNCTION f_reorg_log_facts_before_runtime() RENAME TO f_reorg_log_facts;
      CREATE TRIGGER trg_reorg_log_facts BEFORE INSERT OR UPDATE OR DELETE ON reorg_log
        FOR EACH ROW EXECUTE FUNCTION f_reorg_log_facts();
      DROP FUNCTION f_reorg_review_reason(bigint, bigint, integer);
      DROP FUNCTION f_reorg_affected_steps(bigint);

      DROP TRIGGER trg_indexer_review_guard ON indexer_cursor;
      DROP FUNCTION f_indexer_review_guard();
      ALTER TABLE indexer_cursor DROP COLUMN review_reorg_id;
      ALTER TABLE reorg_log ALTER COLUMN finality_depth SET NOT NULL;
      DROP INDEX uq_chain_event;
      ALTER TABLE chain_event ADD CONSTRAINT uq_chain_event UNIQUE (tx_hash, log_index);
    `);
  }
}
