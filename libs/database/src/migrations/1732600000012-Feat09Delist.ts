import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Ported 1:1 from legacy-python/migrations/versions/0012_feat09_delist.py
 * (SQL captured via `alembic upgrade/downgrade --sql`, PostgreSQL dialect).
 */
export class Feat09Delist1732600000012 implements MigrationInterface {
  name = 'Feat09Delist1732600000012';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX uq_listing_inflight;`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX uq_listing_inflight ON operation (subject_id) WHERE kind IN ('LISTING_CREATE', 'LISTING_DELETE', 'LISTING_BUY') AND status NOT IN ('FINALIZED', 'CHAIN_REVERTED');`,
    );
    await queryRunner.query(`ALTER TABLE operation ADD CONSTRAINT ck_operation_actor_scope
  CHECK (actor_scope ~ '^(merchant|customer|admin|anon|system):.+$');`);
    await queryRunner.query(`-- T3-T6 T9-T11 · F5: who may delist is decided where the row is written
CREATE FUNCTION f_delist_admissible() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  l record;
  v_kind text := split_part(NEW.actor_scope, ':', 1);
  v_id   text := substr(NEW.actor_scope, length(split_part(NEW.actor_scope, ':', 1)) + 2);
BEGIN
  -- a malformed actor_scope is ck_operation_actor_scope's to refuse (it runs after this trigger)
  IF NEW.kind <> 'LISTING_DELETE'
     OR NEW.actor_scope !~ '^(merchant|customer|admin|anon|system):.+$' THEN
    RETURN NEW;
  END IF;
  IF NEW.subject_id IS NULL THEN
    RAISE EXCEPTION 'LISTING_DELETE needs the listing id in subject_id'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_delist_admissible';
  END IF;
  SELECT seller_kind, seller_id, status INTO l FROM listing WHERE id = NEW.subject_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'listing % not found', NEW.subject_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_delist_admissible',
            HINT = 'F5 · not found is a refusal, never the caller''s listing';
  END IF;
  IF v_kind <> 'admin'
     AND (upper(v_kind) IS DISTINCT FROM l.seller_kind OR v_id IS DISTINCT FROM l.seller_id) THEN
    RAISE EXCEPTION 'listing % does not belong to %', NEW.subject_id, NEW.actor_scope
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_delist_admissible';
  END IF;
  IF l.status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'listing % is %, only an ACTIVE listing can be delisted',
      NEW.subject_id, l.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_delist_admissible';
  END IF;
  RETURN NEW;
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_delist_admissible
  BEFORE INSERT OR UPDATE OF kind, subject_id, actor_scope ON operation
  FOR EACH ROW EXECUTE FUNCTION f_delist_admissible();`);
    await queryRunner.query(`-- T23 T26 T26b · the listing lifecycle only moves forward
CREATE FUNCTION f_listing_status_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'PENDING' THEN
      RAISE EXCEPTION 'listing % must start PENDING, not %', NEW.id, NEW.status
        USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_listing_status_transition';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'PENDING' AND NEW.status IN ('ACTIVE', 'FAILED'))
    OR (OLD.status = 'ACTIVE' AND NEW.status IN ('SOLD', 'DELISTED'))) THEN
    RAISE EXCEPTION 'listing %: % → % is not allowed', OLD.id, OLD.status, NEW.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_listing_status_transition',
            HINT = 'SOLD, DELISTED and FAILED are final; relist as a new listing';
  END IF;
  IF NEW.status = 'ACTIVE' AND NEW.active_at IS NULL THEN
    NEW.active_at := now();
  END IF;
  IF NEW.status IN ('SOLD', 'DELISTED') AND NEW.closed_at IS NULL THEN
    NEW.closed_at := now();
  END IF;
  RETURN NEW;
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_listing_status_transition
  BEFORE INSERT OR UPDATE OF status ON listing
  FOR EACH ROW EXECUTE FUNCTION f_listing_status_transition();`);
    await queryRunner.query(`-- T18 T19 · steps of a listing operation run in order
CREATE FUNCTION f_step_order_gate() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_kind text; v_prev text;
BEGIN
  IF NEW.status = 'PENDING' OR NEW.step_index = 1
     OR (TG_OP = 'UPDATE' AND OLD.status <> 'PENDING') THEN
    RETURN NEW;
  END IF;
  SELECT kind INTO v_kind FROM operation WHERE id = NEW.operation_id;
  IF v_kind NOT IN ('LISTING_CREATE', 'LISTING_DELETE', 'LISTING_BUY') THEN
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
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_step_order_gate
  BEFORE INSERT OR UPDATE OF status ON operation_step
  FOR EACH ROW EXECUTE FUNCTION f_step_order_gate();`);
    await queryRunner.query(`-- T21 T22 · close the listing first, then release its codes
CREATE FUNCTION f_coupon_hold_until_closed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_listing text; v_status text;
BEGIN
  IF OLD.released_at IS NOT NULL OR NEW.released_at IS NULL
     OR NEW.subject_type <> 'COUPON_UNIT' THEN
    RETURN NEW;
  END IF;
  SELECT l.id, l.status INTO v_listing, v_status
    FROM listing_item i JOIN listing l ON l.id = i.listing_id
   WHERE i.coupon_code_id = NEW.subject_id AND l.status IN ('PENDING', 'ACTIVE')
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'coupon_code % cannot be released: listing % is %',
      NEW.subject_id, v_listing, v_status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_coupon_hold_until_closed';
  END IF;
  RETURN NEW;
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_coupon_hold_until_closed
  BEFORE UPDATE OF released_at ON reservation
  FOR EACH ROW EXECUTE FUNCTION f_coupon_hold_until_closed();`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP TRIGGER trg_coupon_hold_until_closed ON reservation;`,
    );
    await queryRunner.query(`DROP FUNCTION f_coupon_hold_until_closed();`);
    await queryRunner.query(
      `DROP TRIGGER trg_step_order_gate ON operation_step;`,
    );
    await queryRunner.query(`DROP FUNCTION f_step_order_gate();`);
    await queryRunner.query(
      `DROP TRIGGER trg_listing_status_transition ON listing;`,
    );
    await queryRunner.query(`DROP FUNCTION f_listing_status_transition();`);
    await queryRunner.query(`DROP TRIGGER trg_delist_admissible ON operation;`);
    await queryRunner.query(`DROP FUNCTION f_delist_admissible();`);
    await queryRunner.query(
      `ALTER TABLE operation DROP CONSTRAINT ck_operation_actor_scope;`,
    );
    await queryRunner.query(`DROP INDEX uq_listing_inflight;`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX uq_listing_inflight ON operation (subject_id) WHERE kind IN ('LISTING_CREATE', 'LISTING_DELETE') AND status NOT IN ('FINALIZED', 'CHAIN_REVERTED');`,
    );
  }
}
