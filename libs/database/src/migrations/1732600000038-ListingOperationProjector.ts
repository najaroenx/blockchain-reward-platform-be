import { MigrationInterface, QueryRunner } from 'typeorm';

export class ListingOperationProjector1732600000038
  implements MigrationInterface
{
  name = 'ListingOperationProjector1732600000038';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER FUNCTION f_reorg_review_reason(bigint, bigint, integer)
        RENAME TO f_reorg_review_reason_before_listing;

      CREATE FUNCTION f_reorg_review_reason(p_fork bigint, p_depth bigint, p_limit integer)
      RETURNS text LANGUAGE sql STABLE AS $$
        SELECT coalesce(
          f_reorg_review_reason_before_listing(p_fork, p_depth, p_limit),
          CASE WHEN EXISTS (
            SELECT 1 FROM listing_chain lc
             WHERE lc.created_block >= p_fork
                OR (lc.closed_block IS NOT NULL AND lc.closed_block >= p_fork)
          ) THEN 'finalized listing chain state in the orphaned range' END
        )
      $$;

      ALTER FUNCTION f_apply_event(text) RENAME TO f_apply_event_before_listing;
      ALTER FUNCTION f_apply_decoded_pending(integer) RENAME TO f_apply_decoded_pending_before_listing;
      ALTER FUNCTION f_replay_projection_range(bigint, bigint)
        RENAME TO f_replay_projection_range_before_listing;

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

        SELECT op AS operation_row, s AS step_row, op.kind, op.status, s.status AS step_status
          INTO target
          FROM operation_step s JOIN operation op ON op.id = s.operation_id
         WHERE s.tx_hash = e.tx_hash
         FOR UPDATE OF op, s;
        IF NOT FOUND THEN RETURN false; END IF;
        IF target.kind = 'COUPON_ISSUE' THEN
          RETURN f_project_coupon_issue(e, target.operation_row, target.step_row);
        END IF;
        IF target.kind IN ('LISTING_CREATE', 'LISTING_DELETE', 'THB_MINT') THEN
          -- Receipt projectors verify cross-contract logs and reverts for these kinds.
          RETURN false;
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
               'POINT_TRANSFER', 'COUPON_REDEEM', 'LISTING_BUY' THEN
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
                  AND op.kind NOT IN ('LISTING_CREATE', 'LISTING_DELETE', 'THB_MINT')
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
        base record;
        item record;
      BEGIN
        SELECT * INTO base FROM f_replay_projection_range_before_listing(p_from, p_to);
        from_block := base.from_block;
        to_block := base.to_block;
        events := base.events;
        coupon_types := base.coupon_types;

        FOR item IN
          SELECT e.id AS event_id, e.address, e.args ->> 'listingId' AS chain_listing_id,
                 e.block_number, e.tx_hash, op.subject_id AS listing_id
            FROM chain_event e
            JOIN operation op ON op.id = e.operation_id
            JOIN operation_step s ON s.operation_id = op.id AND s.tx_hash = e.tx_hash
           WHERE e.block_number BETWEEN from_block AND to_block
             AND e.applied_at IS NOT NULL AND e.finalized_at IS NOT NULL AND e.orphaned_at IS NULL
             AND e.decode_status = 'DECODED' AND e.event_name = 'CouponListed'
             AND op.kind = 'LISTING_CREATE' AND op.status = 'FINALIZED' AND s.name = 'listCoupon'
           ORDER BY e.block_number, e.log_index
        LOOP
          INSERT INTO listing_chain
            (listing_id, contract_address, chain_listing_id, created_block, created_tx_hash)
          VALUES
            (item.listing_id, item.address, item.chain_listing_id, item.block_number, item.tx_hash)
          ON CONFLICT DO NOTHING;

          IF NOT EXISTS (
            SELECT 1 FROM listing_chain lc
             WHERE lc.listing_id = item.listing_id
               AND lc.contract_address = item.address
               AND lc.chain_listing_id = item.chain_listing_id
               AND lc.created_block = item.block_number
               AND lc.created_tx_hash = item.tx_hash
          ) THEN
            PERFORM f_apply_fail(item.event_id, 'projector_listing_chain_conflict',
              'Listing already has a conflicting listing_chain mapping');
          END IF;
        END LOOP;

        FOR item IN
          SELECT e.id AS event_id, e.block_number, e.tx_hash, op.subject_id AS listing_id
            FROM chain_event e
            JOIN operation op ON op.id = e.operation_id
            JOIN operation_step s ON s.operation_id = op.id AND s.tx_hash = e.tx_hash
           WHERE e.block_number BETWEEN from_block AND to_block
             AND e.applied_at IS NOT NULL AND e.finalized_at IS NOT NULL AND e.orphaned_at IS NULL
             AND e.decode_status = 'DECODED' AND e.event_name = 'CouponDelisted'
             AND op.kind = 'LISTING_DELETE' AND op.status = 'FINALIZED' AND s.name = 'delistCoupon'
           ORDER BY e.block_number, e.log_index
        LOOP
          UPDATE listing_chain
             SET closed_block = item.block_number,
                 closed_tx_hash = item.tx_hash,
                 close_reason = 'CANCELLED'
           WHERE listing_id = item.listing_id AND close_reason IS NULL;

          IF NOT EXISTS (
            SELECT 1 FROM listing_chain lc
             WHERE lc.listing_id = item.listing_id
               AND lc.closed_block = item.block_number
               AND lc.closed_tx_hash = item.tx_hash
               AND lc.close_reason = 'CANCELLED'
          ) THEN
            PERFORM f_apply_fail(item.event_id, 'projector_listing_close_conflict',
              'Listing close state conflicts with finalized CouponDelisted event');
          END IF;
        END LOOP;

        RETURN NEXT;
      END $$;
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP FUNCTION f_replay_projection_range(bigint, bigint);
      ALTER FUNCTION f_replay_projection_range_before_listing(bigint, bigint)
        RENAME TO f_replay_projection_range;
      DROP FUNCTION f_apply_decoded_pending(integer);
      ALTER FUNCTION f_apply_decoded_pending_before_listing(integer)
        RENAME TO f_apply_decoded_pending;
      DROP FUNCTION f_apply_event(text);
      ALTER FUNCTION f_apply_event_before_listing(text)
        RENAME TO f_apply_event;
      DROP FUNCTION f_reorg_review_reason(bigint, bigint, integer);
      ALTER FUNCTION f_reorg_review_reason_before_listing(bigint, bigint, integer)
        RENAME TO f_reorg_review_reason;
    `);
  }
}
