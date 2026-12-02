import { MigrationInterface, QueryRunner } from 'typeorm';

export class IndexerProjectionReplay1732600000022
  implements MigrationInterface
{
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER FUNCTION f_apply_legacy_event(text) RENAME TO f_apply_legacy_event_before_replay;
      ALTER FUNCTION f_project_coupon_type_created(chain_event, operation, operation_step)
        RENAME TO f_project_coupon_type_created_before_replay;

      CREATE FUNCTION f_project_legacy_balance_event(e chain_event) RETURNS void LANGUAGE plpgsql AS $$
      DECLARE
        v_args jsonb; v_type text; v_code text; v_ref text; i integer;
        v_ids jsonb; v_values jsonb;
      BEGIN
        v_args := e.args::jsonb;

        CASE e.event_name
        WHEN 'CouponTransfer' THEN
          v_ids := v_args -> 'ids';
          v_values := v_args -> 'values';
          IF jsonb_typeof(v_ids) IS DISTINCT FROM 'array'
             OR jsonb_typeof(v_values) IS DISTINCT FROM 'array'
             OR jsonb_array_length(v_ids) <> jsonb_array_length(v_values)
             OR jsonb_array_length(v_ids) = 0 THEN
            PERFORM f_apply_fail(e.id, 'apply_bad_args', 'ids and values are two lists of one length');
          END IF;
          FOR i IN 0 .. jsonb_array_length(v_ids) - 1 LOOP
            IF NOT f_is_uint256(v_values ->> i, false) THEN
              PERFORM f_apply_fail(e.id, 'apply_bad_args', 'a value is not a uint256');
            END IF;
            SELECT coupon_type_id INTO v_type FROM coupon_type_chain
             WHERE lower(contract_address) = lower(e.address) AND chain_type_id = v_ids ->> i;
            IF NOT FOUND THEN
              PERFORM f_apply_fail(e.id, 'apply_unknown_coupon_type',
                format('no coupon type %s on %s', v_ids ->> i, e.address));
            END IF;
            PERFORM f_project_coupon(e, v_type, v_args ->> 'from', -(v_values ->> i)::numeric);
            PERFORM f_project_coupon(e, v_type, v_args ->> 'to', (v_values ->> i)::numeric);
          END LOOP;

        WHEN 'PointTransfer' THEN
          IF NOT f_is_uint256(v_args ->> 'value', false) THEN
            PERFORM f_apply_fail(e.id, 'apply_bad_args', 'value is not a uint256');
          END IF;
          SELECT point_type_id INTO v_type FROM point_type_chain
           WHERE lower(contract_address) = lower(e.address);
          IF NOT FOUND THEN
            PERFORM f_apply_fail(e.id, 'apply_unknown_point_type', 'no point type at ' || e.address);
          END IF;
          PERFORM f_project_point(e, v_type, v_args ->> 'from', -(v_args ->> 'value')::numeric);
          PERFORM f_project_point(e, v_type, v_args ->> 'to', (v_args ->> 'value')::numeric);

        WHEN 'CouponRedeemed' THEN
          SELECT coupon_type_id INTO v_type FROM coupon_type_chain
           WHERE lower(contract_address) = lower(e.address) AND chain_type_id = v_args ->> 'typeId';
          IF NOT FOUND THEN
            PERFORM f_apply_fail(e.id, 'apply_unknown_coupon_type',
              format('no coupon type %s on %s', v_args ->> 'typeId', e.address));
          END IF;
          IF jsonb_typeof(v_args -> 'redeemCodes') IS DISTINCT FROM 'array'
             OR (v_args ->> 'amount') IS DISTINCT FROM jsonb_array_length(v_args -> 'redeemCodes')::text
          THEN
            PERFORM f_apply_fail(e.id, 'apply_bad_args', 'amount is the number of redeemCodes');
          END IF;
          FOR v_ref IN SELECT jsonb_array_elements_text(v_args -> 'redeemCodes') LOOP
            SELECT id INTO v_code FROM coupon_code
             WHERE code_ref = lower(v_ref) AND coupon_type_id = v_type;
            IF NOT FOUND THEN
              PERFORM f_apply_fail(e.id, 'apply_unknown_code',
                format('%s is no code of %s', v_ref, v_type));
            END IF;
            INSERT INTO coupon_redemption (coupon_code_id, redeemer_kind, redeemer_id, chain_event_id,
                                           as_of_block, as_of_time)
            SELECT v_code, h.kind, h.id, e.id, e.block_number, e.block_timestamp
              FROM f_holder_of(v_args ->> 'owner') h;
          END LOOP;

        ELSE
          NULL;  -- Unknown events have no projection effects.
        END CASE;

      END $$;

      CREATE FUNCTION f_apply_legacy_event(p_event_id text) RETURNS boolean LANGUAGE plpgsql AS $$
      DECLARE
        e chain_event;
      BEGIN
        PERFORM pg_advisory_xact_lock(hashtext('indexer'));
        SELECT * INTO e FROM chain_event WHERE id = p_event_id FOR UPDATE;
        IF NOT FOUND THEN
          PERFORM f_apply_fail(p_event_id, 'apply_unknown_event', 'no such chain_event');
        END IF;
        IF e.orphaned_at IS NOT NULL OR e.applied_at IS NOT NULL THEN
          RETURN false;
        END IF;
        PERFORM f_project_legacy_balance_event(e);
        UPDATE chain_event SET applied_at = now() WHERE id = e.id;
        RETURN true;
      END $$;

      CREATE FUNCTION f_store_coupon_type_mapping(e chain_event, p_coupon_id text)
      RETURNS void LANGUAGE plpgsql AS $$
      DECLARE v_type_id text := e.args ->> 'typeId';
      BEGIN
        INSERT INTO coupon_type_chain
          (coupon_type_id, contract_address, chain_type_id, deployed_block, deployed_tx_hash, applied_at)
        VALUES (p_coupon_id, e.address, v_type_id, e.block_number, e.tx_hash, coalesce(e.applied_at, now()))
        ON CONFLICT DO NOTHING;

        IF NOT EXISTS (
          SELECT 1 FROM coupon_type_chain c
          WHERE c.coupon_type_id = p_coupon_id AND c.contract_address = e.address
            AND c.chain_type_id = v_type_id AND c.deployed_block = e.block_number
            AND c.deployed_tx_hash = e.tx_hash
        ) THEN
          PERFORM f_apply_fail(e.id, 'projector_coupon_type_conflict',
            'Coupon Type already has a different on-chain mapping');
        END IF;
      END $$;

      CREATE FUNCTION f_project_coupon_type_created(
        e chain_event, op operation, step operation_step
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      DECLARE v_type_id text;
      BEGIN
        IF e.event_name <> 'CouponTypeCreated'
           OR e.topic0 <> '0x20807f413b6c23dbfdf1ad0a1faacac48f2e0b6a025672f2d37c4d70e1c586df' THEN
          RETURN false;
        END IF;

        v_type_id := e.args ->> 'typeId';
        IF step.name <> 'createCouponType'
           OR step.status <> op.status
           OR f_is_uint256(v_type_id, false) IS NOT TRUE
           OR NOT EXISTS (
             SELECT 1 FROM coupon_type t WHERE t.id = op.subject_id
               AND op.actor_scope = 'merchant:' || t.merchant_id
               AND t.name = e.args ->> 'name'
           ) THEN
          PERFORM f_apply_fail(e.id, 'projector_coupon_type_mismatch',
            'CouponTypeCreated does not match the submitted operation');
        END IF;

        PERFORM f_store_coupon_type_mapping(e, op.subject_id);

        IF op.status = 'SUBMITTED' THEN
          UPDATE operation_step SET status = 'CONFIRMED', confirmed_at = e.block_timestamp
           WHERE id = step.id;
          PERFORM set_config('app.operation_actor', 'SYSTEM', true);
          PERFORM set_config('app.operation_event_tx_hash', e.tx_hash, true);
          PERFORM set_config('app.operation_event_metadata',
            json_build_object('chainEventId', e.id, 'blockNumber', e.block_number::text)::text,
            true);
          UPDATE operation SET status = 'CONFIRMED' WHERE id = op.id;
        END IF;

        UPDATE chain_event SET operation_id = op.id, applied_at = now() WHERE id = e.id;
        RETURN true;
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
        SELECT full_replay OR coalesce(bool_or(event_name = 'CouponTransfer'), false),
               full_replay OR coalesce(bool_or(event_name = 'PointTransfer'), false),
               full_replay OR coalesce(bool_or(event_name = 'CouponRedeemed'), false)
          INTO rebuild_coupon, rebuild_point, rebuild_redemption
          FROM chain_event
          WHERE block_number BETWEEN from_block AND to_block
            AND decode_status <> 'DECODED' AND applied_at IS NOT NULL AND orphaned_at IS NULL;

        IF rebuild_coupon THEN DELETE FROM coupon_holding; END IF;
        IF rebuild_point THEN DELETE FROM point_balance; END IF;
        IF rebuild_redemption THEN DELETE FROM coupon_redemption; END IF;

        FOR entry IN
          SELECT e AS event_row FROM chain_event e
          WHERE e.applied_at IS NOT NULL AND e.orphaned_at IS NULL AND e.decode_status <> 'DECODED'
            AND ((rebuild_coupon AND e.event_name = 'CouponTransfer')
              OR (rebuild_point AND e.event_name = 'PointTransfer')
              OR (rebuild_redemption AND e.event_name = 'CouponRedeemed'))
          ORDER BY e.block_number, e.log_index
        LOOP
          PERFORM f_project_legacy_balance_event(entry.event_row);
          events := events + 1;
        END LOOP;
        RETURN NEXT;
      END $$;
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP FUNCTION f_replay_projection_range(bigint, bigint);
      DROP FUNCTION f_project_coupon_type_created(chain_event, operation, operation_step);
      ALTER FUNCTION f_project_coupon_type_created_before_replay(chain_event, operation, operation_step)
        RENAME TO f_project_coupon_type_created;
      DROP FUNCTION f_store_coupon_type_mapping(chain_event, text);
      DROP FUNCTION f_apply_legacy_event(text);
      ALTER FUNCTION f_apply_legacy_event_before_replay(text) RENAME TO f_apply_legacy_event;
      DROP FUNCTION f_project_legacy_balance_event(chain_event);
    `);
  }
}
