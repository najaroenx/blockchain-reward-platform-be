import { MigrationInterface, QueryRunner } from 'typeorm';

export class IndexerOperationProjector1732600000020
  implements MigrationInterface
{
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER FUNCTION f_apply_event(text) RENAME TO f_apply_legacy_event;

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

        INSERT INTO coupon_type_chain
          (coupon_type_id, contract_address, chain_type_id, deployed_block, deployed_tx_hash)
        VALUES (op.subject_id, e.address, v_type_id, e.block_number, e.tx_hash)
        ON CONFLICT DO NOTHING;

        IF NOT EXISTS (
          SELECT 1 FROM coupon_type_chain c
          WHERE c.coupon_type_id = op.subject_id AND c.contract_address = e.address
            AND c.chain_type_id = v_type_id AND c.deployed_block = e.block_number
            AND c.deployed_tx_hash = e.tx_hash
        ) THEN
          PERFORM f_apply_fail(e.id, 'projector_coupon_type_conflict',
            'Coupon Type already has a different on-chain mapping');
        END IF;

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

      CREATE FUNCTION f_apply_event(p_event_id text) RETURNS boolean LANGUAGE plpgsql AS $$
      DECLARE e chain_event; target record;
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
        IF NOT FOUND OR target.status NOT IN ('SUBMITTED', 'CONFIRMED', 'FINALIZED')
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
                  AND s.status IN ('SUBMITTED', 'CONFIRMED', 'FINALIZED')
                  AND op.status IN ('SUBMITTED', 'CONFIRMED', 'FINALIZED')
                  AND (op.kind <> 'COUPON_TYPE_CREATE' OR e.event_name = 'CouponTypeCreated')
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
      DROP FUNCTION f_apply_event(text);
      DROP FUNCTION f_project_coupon_type_created(chain_event, operation, operation_step);
      ALTER FUNCTION f_apply_legacy_event(text) RENAME TO f_apply_event;
    `);
  }
}
