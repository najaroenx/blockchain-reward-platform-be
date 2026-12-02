import { MigrationInterface, QueryRunner } from 'typeorm';

export class CouponIssueProjector1732600000025 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE FUNCTION f_project_coupon_issue_holding(e chain_event) RETURNS void LANGUAGE plpgsql AS $$
      DECLARE v_coupon_id text;
      BEGIN
        SELECT coupon_type_id INTO v_coupon_id FROM coupon_type_chain
          WHERE contract_address = e.address AND chain_type_id = e.args ->> 'typeId';
        IF NOT FOUND THEN
          PERFORM f_apply_fail(e.id, 'projector_coupon_issue_type_missing',
            'CouponMinted has no coupon type mapping');
        END IF;
        PERFORM f_project_coupon(e, v_coupon_id, e.args ->> 'to', (e.args ->> 'amount')::numeric);
      END $$;

      CREATE FUNCTION f_project_coupon_issue(e chain_event, op operation, step operation_step)
      RETURNS boolean LANGUAGE plpgsql AS $$
      DECLARE batch record; planned bigint; linked_events integer;
      BEGIN
        IF e.event_name <> 'CouponMinted'
           OR e.topic0 <> '0x26a319ba41e6b9443b3f6f92906e17200dd47364af11a4fd549f5996e513b353' THEN
          RETURN false;
        END IF;
        IF op.status NOT IN ('SUBMITTED', 'CONFIRMED', 'FINALIZED', 'ORPHANED')
           OR step.status NOT IN ('SUBMITTED', 'CONFIRMED', 'FINALIZED', 'ORPHANED')
           OR (step.status IN ('SUBMITTED', 'ORPHANED') AND op.status NOT IN ('SUBMITTED', 'ORPHANED')) THEN
          RETURN false;
        END IF;
        -- A confirmable step has one canonical mint. Previously confirmed steps
        -- participate again only when replay is applying their original linked log.
        SELECT count(*) INTO linked_events FROM chain_event
          WHERE tx_hash = e.tx_hash AND address = e.address AND orphaned_at IS NULL
            AND decode_status = 'DECODED' AND event_name = 'CouponMinted';
        IF linked_events <> 1
           OR (step.status IN ('CONFIRMED', 'FINALIZED') AND e.operation_id IS DISTINCT FROM op.id)
           OR (e.operation_id IS NOT NULL AND e.operation_id <> op.id)
           OR step.mint_count IS NULL OR step.recipient_count <> 1
           OR e.args ->> 'amount' IS DISTINCT FROM step.mint_count::text
           OR f_is_uint256(e.args ->> 'typeId', false) IS NOT TRUE THEN
          PERFORM f_apply_fail(e.id, 'projector_coupon_issue_mismatch',
            'CouponMinted does not match a single planned mint step');
        END IF;

        SELECT b.quantity, count(*) OVER () AS matches INTO batch
          FROM issue_batch b JOIN coupon_type t ON t.id = b.coupon_type_id
          JOIN coupon_type_chain m ON m.coupon_type_id = t.id
          JOIN wallet w ON w.owner_kind = 'MERCHANT' AND w.owner_id = t.merchant_id
          WHERE b.operation_id = op.id AND b.coupon_type_id = op.subject_id
            AND op.actor_scope = 'merchant:' || t.merchant_id
            AND (t.status = 'LIVE' OR (t.status = 'RETIRED' AND e.operation_id = op.id))
            AND w.status = 'LIVE' AND w.address = e.args ->> 'to'
            AND m.contract_address = e.address AND m.chain_type_id = e.args ->> 'typeId'
          LIMIT 1;
        SELECT CASE WHEN count(*) = count(mint_count) AND bool_and(recipient_count = 1)
                    THEN sum(mint_count) END INTO planned
          FROM operation_step WHERE operation_id = op.id;
        IF batch.matches IS DISTINCT FROM 1::bigint OR planned IS DISTINCT FROM batch.quantity::bigint THEN
          PERFORM f_apply_fail(e.id, 'projector_coupon_issue_batch_mismatch',
            'CouponMinted does not match the issue batch, merchant wallet or chain type');
        END IF;

        PERFORM f_project_coupon_issue_holding(e);
        IF step.status IN ('SUBMITTED', 'ORPHANED') THEN
          PERFORM set_config('app.operation_actor', 'SYSTEM', true);
          PERFORM set_config('app.operation_event_tx_hash', e.tx_hash, true);
          PERFORM set_config('app.operation_event_metadata', json_build_object(
            'chainEventId', e.id, 'blockNumber', e.block_number::text
          )::text, true);
          UPDATE operation SET status = 'SUBMITTED' WHERE id = op.id AND status = 'ORPHANED';
          UPDATE operation_step SET status = 'CONFIRMED', confirmed_at = e.block_timestamp WHERE id = step.id;
          UPDATE operation SET status = 'CONFIRMED' WHERE id = op.id AND status = 'SUBMITTED'
            AND NOT EXISTS (
              SELECT 1 FROM operation_step
              WHERE operation_id = op.id AND status NOT IN ('CONFIRMED', 'FINALIZED')
            );
        END IF;
        UPDATE chain_event SET operation_id = op.id, applied_at = now() WHERE id = e.id;
        RETURN true;
      END $$;

      ALTER FUNCTION f_apply_event(text) RENAME TO f_apply_event_before_coupon_issue;
      ALTER FUNCTION f_apply_decoded_pending(integer) RENAME TO f_apply_decoded_pending_before_coupon_issue;
      ALTER FUNCTION f_replay_projection_range(bigint, bigint) RENAME TO f_replay_projection_range_before_coupon_issue;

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
        IF target.kind = 'COUPON_ISSUE' THEN
          RETURN f_project_coupon_issue(e, target.operation_row, target.step_row);
        END IF;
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
               'POINT_TRANSFER', 'COUPON_REDEEM', 'LISTING_CREATE',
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
                      AND (op.kind <> 'COUPON_TYPE_CREATE' OR e.event_name = 'CouponTypeCreated')
                      AND (op.kind <> 'COUPON_ISSUE' OR e.event_name = 'CouponMinted'))
                    OR (s.status = 'ORPHANED' AND op.status IN ('ORPHANED', 'SUBMITTED')
                      AND op.kind = 'COUPON_ISSUE' AND e.event_name = 'CouponMinted')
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

      CREATE FUNCTION f_replay_projection_range(p_from bigint, p_to bigint)
      RETURNS TABLE (from_block bigint, to_block bigint, events integer, coupon_types integer)
      LANGUAGE plpgsql AS $$
      DECLARE
        tip bigint; full_replay boolean; rebuild_coupon boolean;
        rebuild_point boolean; rebuild_redemption boolean; entry record;
      BEGIN
        PERFORM pg_advisory_xact_lock(hashtext('indexer'));
        tip := coalesce((SELECT last_block FROM indexer_cursor WHERE id = 'main'), 0);
        from_block := coalesce(p_from, 0);
        to_block := coalesce(p_to, tip);
        IF from_block < 0 OR to_block < from_block OR to_block > tip THEN
          RAISE EXCEPTION 'Replay range must be within the indexed cursor (0 to %).', tip
            USING ERRCODE = 'check_violation', CONSTRAINT = 'replay_range_invalid';
        END IF;

        events := 0;
        coupon_types := 0;
        FOR entry IN
          SELECT e AS event_row, op.subject_id
          FROM chain_event e JOIN operation op ON op.id = e.operation_id
          JOIN operation_step s ON s.operation_id = op.id AND s.tx_hash = e.tx_hash
          WHERE e.block_number BETWEEN from_block AND to_block
            AND e.applied_at IS NOT NULL AND e.orphaned_at IS NULL
            AND e.decode_status = 'DECODED' AND e.event_name = 'CouponTypeCreated'
            AND op.kind = 'COUPON_TYPE_CREATE' AND s.name = 'createCouponType'
          ORDER BY e.block_number, e.log_index
        LOOP
          PERFORM f_store_coupon_type_mapping(entry.event_row, entry.subject_id);
          coupon_types := coupon_types + 1;
        END LOOP;

        -- A range selects projection families. Balance deltas need the complete
        -- applied history of each selected family, including the suffix above to_block.
        full_replay := from_block = 0 AND to_block = tip;
        SELECT full_replay OR coalesce(bool_or(
                 (e.decode_status <> 'DECODED' AND e.event_name = 'CouponTransfer')
                 OR (e.decode_status = 'DECODED' AND e.event_name = 'CouponMinted' AND op.kind = 'COUPON_ISSUE')
               ), false),
               full_replay OR coalesce(bool_or(e.decode_status <> 'DECODED' AND e.event_name = 'PointTransfer'), false),
               full_replay OR coalesce(bool_or(e.decode_status <> 'DECODED' AND e.event_name = 'CouponRedeemed'), false)
          INTO rebuild_coupon, rebuild_point, rebuild_redemption
          FROM chain_event e LEFT JOIN operation op ON op.id = e.operation_id
          WHERE e.block_number BETWEEN from_block AND to_block
            AND e.applied_at IS NOT NULL AND e.orphaned_at IS NULL;

        IF rebuild_coupon THEN DELETE FROM coupon_holding; END IF;
        IF rebuild_point THEN DELETE FROM point_balance; END IF;
        IF rebuild_redemption THEN DELETE FROM coupon_redemption; END IF;

        FOR entry IN
          SELECT e AS event_row, e.event_name
          FROM chain_event e LEFT JOIN operation op ON op.id = e.operation_id
          WHERE e.applied_at IS NOT NULL AND e.orphaned_at IS NULL AND (
            (e.decode_status <> 'DECODED' AND (
              (rebuild_coupon AND e.event_name = 'CouponTransfer')
              OR (rebuild_point AND e.event_name = 'PointTransfer')
              OR (rebuild_redemption AND e.event_name = 'CouponRedeemed')
            ))
            OR (rebuild_coupon AND e.decode_status = 'DECODED'
              AND e.event_name = 'CouponMinted' AND op.kind = 'COUPON_ISSUE')
          )
          ORDER BY e.block_number, e.log_index
        LOOP
          IF entry.event_name = 'CouponMinted' THEN
            PERFORM f_project_coupon_issue_holding(entry.event_row);
          ELSE
            PERFORM f_project_legacy_balance_event(entry.event_row);
          END IF;
          events := events + 1;
        END LOOP;
        RETURN NEXT;
      END $$;
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP FUNCTION f_replay_projection_range(bigint, bigint);
      ALTER FUNCTION f_replay_projection_range_before_coupon_issue(bigint, bigint)
        RENAME TO f_replay_projection_range;
      DROP FUNCTION f_apply_decoded_pending(integer);
      ALTER FUNCTION f_apply_decoded_pending_before_coupon_issue(integer) RENAME TO f_apply_decoded_pending;
      DROP FUNCTION f_apply_event(text);
      ALTER FUNCTION f_apply_event_before_coupon_issue(text) RENAME TO f_apply_event;
      DROP FUNCTION f_project_coupon_issue(chain_event, operation, operation_step);
      DROP FUNCTION f_project_coupon_issue_holding(chain_event);
    `);
  }
}
