import { MigrationInterface, QueryRunner } from 'typeorm';

const stepOrderGate = (kinds: string[]) => `
      CREATE OR REPLACE FUNCTION f_step_order_gate() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_kind text; v_prev text;
BEGIN
  IF NEW.status = 'PENDING' OR NEW.step_index = 1
     OR (TG_OP = 'UPDATE' AND OLD.status <> 'PENDING') THEN
    RETURN NEW;
  END IF;
  SELECT kind INTO v_kind FROM operation WHERE id = NEW.operation_id;
  IF v_kind NOT IN (${kinds.map((kind) => `'${kind}'`).join(', ')}) THEN
    RETURN NEW;
  END IF;
  SELECT status INTO v_prev FROM operation_step
   WHERE operation_id = NEW.operation_id AND step_index = NEW.step_index - 1;
  IF v_prev IS DISTINCT FROM 'FINALIZED' THEN
    RAISE EXCEPTION 'step % of operation % cannot leave PENDING: step % is %',
      NEW.step_index, NEW.operation_id, NEW.step_index - 1, coalesce(v_prev, 'missing')
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_step_order_gate';
  END IF;
  RETURN NEW;
END $$;`;

const listingKinds = ['LISTING_CREATE', 'LISTING_DELETE', 'LISTING_BUY'];

export class Feat01MerchantProvisionGuards1732600000044
  implements MigrationInterface
{
  name = 'Feat01MerchantProvisionGuards1732600000044';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE INDEX ix_merchant_pending ON merchant (created_at) WHERE status = 'PENDING';
      CREATE INDEX ix_admin_merchant ON merchant_admin (merchant_id);
      CREATE INDEX ix_idem_expiry ON idempotency_key (expires_at);
      CREATE INDEX ix_operation_open ON operation (created_at)
        WHERE status NOT IN ('FINALIZED', 'CHAIN_REVERTED');
      -- uq_provision_inflight omits finished operations, which the activation guard must see.
      CREATE INDEX ix_merchant_provision_subject ON operation (subject_id)
        WHERE kind = 'MERCHANT_PROVISION';
    `);

    await queryRunner.query(
      stepOrderGate([...listingKinds, 'MERCHANT_PROVISION']),
    );

    await queryRunner.query(`
      ALTER FUNCTION f_apply_event(text) RENAME TO f_apply_event_before_merchant_provision;
      ALTER FUNCTION f_apply_decoded_pending(integer)
        RENAME TO f_apply_decoded_pending_before_merchant_provision;

      CREATE FUNCTION f_apply_event(p_event_id text) RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock(hashtext('indexer'));
        IF EXISTS (
          SELECT 1 FROM chain_event e
            JOIN operation_step s ON s.tx_hash = e.tx_hash
            JOIN operation op ON op.id = s.operation_id
           WHERE e.id = p_event_id AND e.decode_status = 'DECODED'
             AND op.kind = 'MERCHANT_PROVISION'
        ) THEN
          -- The receipt projector verifies Marketplace and Coupon logs for this kind.
          RETURN false;
        END IF;
        RETURN f_apply_event_before_merchant_provision(p_event_id);
      END $$;

      -- Restated from 0038: the kind filter must run before LIMIT, so it cannot wrap the old one.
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
                  AND op.kind NOT IN
                    ('LISTING_CREATE', 'LISTING_DELETE', 'THB_MINT', 'MERCHANT_PROVISION')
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

      ALTER FUNCTION f_reorg_review_reason(bigint, bigint, integer)
        RENAME TO f_reorg_review_reason_before_merchant_provision;

      -- Checked first: the earlier function reports any finalized event with a generic reason.
      CREATE FUNCTION f_reorg_review_reason(p_fork bigint, p_depth bigint, p_limit integer)
      RETURNS text LANGUAGE sql STABLE AS $$
        SELECT coalesce(
          CASE WHEN EXISTS (
            SELECT 1 FROM chain_event e JOIN operation op ON op.id = e.operation_id
             WHERE op.kind = 'MERCHANT_PROVISION' AND e.block_number >= p_fork
               AND e.finalized_at IS NOT NULL AND e.orphaned_at IS NULL
          ) THEN 'finalized merchant provision state in the orphaned range' END,
          f_reorg_review_reason_before_merchant_provision(p_fork, p_depth, p_limit)
        )
      $$;
    `);

    await queryRunner.query(`
      CREATE FUNCTION f_merchant_activation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM operation WHERE kind = 'MERCHANT_PROVISION' AND subject_id = NEW.id
        ) AND NOT EXISTS (
          SELECT 1 FROM operation op
            JOIN operation_step s1 ON s1.operation_id = op.id AND s1.step_index = 1
             AND s1.name = 'whitelistMerchant' AND s1.status = 'FINALIZED'
            JOIN operation_step s2 ON s2.operation_id = op.id AND s2.step_index = 2
             AND s2.name = 'setApprovalForAll' AND s2.status = 'FINALIZED'
            JOIN wallet w ON w.owner_kind = 'MERCHANT' AND w.owner_id = NEW.id
             AND w.status = 'LIVE'
           WHERE op.kind = 'MERCHANT_PROVISION' AND op.subject_id = NEW.id
             -- The projector activates the merchant just before it finalizes the operation.
             AND op.status IN ('CONFIRMED', 'FINALIZED')
        ) THEN
          RAISE EXCEPTION
            'merchant % cannot become ACTIVE: provisioning is not final or its wallet is not LIVE',
            NEW.id
            USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_merchant_activation_guard';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER trg_merchant_activation_guard BEFORE UPDATE OF status ON merchant
        FOR EACH ROW WHEN (OLD.status <> 'ACTIVE' AND NEW.status = 'ACTIVE')
        EXECUTE FUNCTION f_merchant_activation_guard();
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP TRIGGER trg_merchant_activation_guard ON merchant;
      DROP FUNCTION f_merchant_activation_guard();

      DROP FUNCTION f_reorg_review_reason(bigint, bigint, integer);
      ALTER FUNCTION f_reorg_review_reason_before_merchant_provision(bigint, bigint, integer)
        RENAME TO f_reorg_review_reason;
      DROP FUNCTION f_apply_decoded_pending(integer);
      ALTER FUNCTION f_apply_decoded_pending_before_merchant_provision(integer)
        RENAME TO f_apply_decoded_pending;
      DROP FUNCTION f_apply_event(text);
      ALTER FUNCTION f_apply_event_before_merchant_provision(text) RENAME TO f_apply_event;
    `);

    await queryRunner.query(stepOrderGate(listingKinds));

    await queryRunner.query(`
      DROP INDEX ix_merchant_provision_subject;
      DROP INDEX ix_operation_open;
      DROP INDEX ix_idem_expiry;
      DROP INDEX ix_admin_merchant;
      DROP INDEX ix_merchant_pending;
    `);
  }
}
