import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Ported 1:1 from legacy-python/migrations/versions/0011_feat08_listing.py
 * (SQL captured via `alembic upgrade/downgrade --sql`, PostgreSQL dialect).
 */
export class Feat08Listing1732600000011 implements MigrationInterface {
  name = 'Feat08Listing1732600000011';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE UNIQUE INDEX uq_listing_inflight ON operation (subject_id) WHERE kind IN ('LISTING_CREATE', 'LISTING_DELETE') AND status NOT IN ('FINALIZED', 'CHAIN_REVERTED');`,
    );
    await queryRunner.query(`ALTER TABLE listing ADD CONSTRAINT ck_listing_unit_price_uint256
  CHECK (f_is_uint256(unit_price, true));`);
    await queryRunner.query(`ALTER TABLE listing_chain ADD CONSTRAINT ck_listing_chain_id_uint256
  CHECK (f_is_uint256(chain_listing_id, false));`);
    await queryRunner.query(`-- T2b T4-T7 T9b · RFD 12 F5: the database decides, not a guard in code
CREATE FUNCTION f_listing_item_valid() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  c  record;
  l  record;
  v_other text;
BEGIN
  -- lock the code first: two transactions listing the same code queue here
  SELECT cc.state, cc.holder_kind, cc.holder_id, cc.coupon_type_id, t.expires_at
    INTO c
    FROM coupon_code cc JOIN coupon_type t ON t.id = cc.coupon_type_id
   WHERE cc.id = NEW.coupon_code_id
     FOR NO KEY UPDATE OF cc;
  SELECT seller_kind, seller_id, coupon_type_id, status INTO l
    FROM listing WHERE id = NEW.listing_id;

  IF l.status IS DISTINCT FROM 'PENDING' THEN
    RAISE EXCEPTION 'listing % is %: items are fixed once it leaves PENDING',
      NEW.listing_id, l.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_listing_item_valid';
  END IF;
  IF c.state IS DISTINCT FROM 'HELD' THEN
    RAISE EXCEPTION 'coupon_code % is %, only a HELD code can be listed',
      NEW.coupon_code_id, coalesce(c.state, 'missing')
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_listing_item_valid';
  END IF;
  IF c.holder_kind IS DISTINCT FROM l.seller_kind OR c.holder_id IS DISTINCT FROM l.seller_id THEN
    RAISE EXCEPTION 'coupon_code % is not held by the seller of listing %',
      NEW.coupon_code_id, NEW.listing_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_listing_item_valid';
  END IF;
  IF c.coupon_type_id IS DISTINCT FROM l.coupon_type_id THEN
    RAISE EXCEPTION 'coupon_code % is of type %, listing % sells type %',
      NEW.coupon_code_id, c.coupon_type_id, NEW.listing_id, l.coupon_type_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_listing_item_valid';
  END IF;
  IF c.expires_at <= now() THEN
    RAISE EXCEPTION 'coupon_code % expired at %', NEW.coupon_code_id, c.expires_at
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_listing_item_valid';
  END IF;
  SELECT i.listing_id INTO v_other
    FROM listing_item i JOIN listing o ON o.id = i.listing_id
   WHERE i.coupon_code_id = NEW.coupon_code_id AND i.listing_id <> NEW.listing_id
     AND o.status IN ('PENDING', 'ACTIVE')
   LIMIT 1;
  IF v_other IS NOT NULL THEN
    RAISE EXCEPTION 'coupon_code % is already in open listing %', NEW.coupon_code_id, v_other
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_listing_item_valid',
            HINT = 'RFD 12 D3 · one code, one open listing';
  END IF;
  RETURN NEW;
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_listing_item_valid
  BEFORE INSERT OR UPDATE OF listing_id, coupon_code_id ON listing_item
  FOR EACH ROW EXECUTE FUNCTION f_listing_item_valid();`);
    await queryRunner.query(`-- T3 · the extra item is refused at once
CREATE FUNCTION f_listing_item_max() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_q integer; v_n integer;
BEGIN
  SELECT quantity INTO v_q FROM listing WHERE id = NEW.listing_id FOR NO KEY UPDATE;
  SELECT count(*) INTO v_n FROM listing_item WHERE listing_id = NEW.listing_id;
  IF v_n > v_q THEN
    RAISE EXCEPTION 'listing % has % items, more than its quantity %', NEW.listing_id, v_n, v_q
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_listing_item_max';
  END IF;
  RETURN NULL;
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_listing_item_max
  AFTER INSERT OR UPDATE OF listing_id ON listing_item
  FOR EACH ROW EXECUTE FUNCTION f_listing_item_max();`);
    await queryRunner.query(`-- T3b · at commit a listing holds exactly \`quantity\` items (the listed amount on chain)
CREATE FUNCTION f_listing_item_count() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_id text; v_q integer; v_n integer;
BEGIN
  IF TG_TABLE_NAME = 'listing' THEN
    v_id := NEW.id;
  ELSIF TG_OP = 'DELETE' THEN
    v_id := OLD.listing_id;
  ELSE
    v_id := NEW.listing_id;
  END IF;
  SELECT quantity INTO v_q FROM listing WHERE id = v_id;
  IF NOT FOUND THEN
    RETURN NULL;  -- the listing itself was deleted
  END IF;
  SELECT count(*) INTO v_n FROM listing_item WHERE listing_id = v_id;
  IF v_n <> v_q THEN
    RAISE EXCEPTION 'listing % has % items, its quantity is %', v_id, v_n, v_q
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_listing_item_count',
            HINT = 'quantity is the amount listed on chain: write every item with the listing';
  END IF;
  RETURN NULL;
END $$;`);
    await queryRunner.query(`CREATE CONSTRAINT TRIGGER trg_listing_item_count
  AFTER INSERT OR UPDATE OF quantity ON listing
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION f_listing_item_count();`);
    await queryRunner.query(`CREATE CONSTRAINT TRIGGER trg_listing_item_count
  AFTER INSERT OR DELETE OR UPDATE OF listing_id ON listing_item
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION f_listing_item_count();`);
    await queryRunner.query(`-- T17 · chain-sourced columns are fixed; the close is written once
CREATE FUNCTION f_listing_chain_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.listing_id IS DISTINCT FROM OLD.listing_id
     OR NEW.contract_address IS DISTINCT FROM OLD.contract_address
     OR NEW.chain_listing_id IS DISTINCT FROM OLD.chain_listing_id
     OR NEW.created_block IS DISTINCT FROM OLD.created_block
     OR NEW.created_tx_hash IS DISTINCT FROM OLD.created_tx_hash
     OR (OLD.close_reason IS NOT NULL AND (
            NEW.close_reason IS DISTINCT FROM OLD.close_reason
         OR NEW.closed_block IS DISTINCT FROM OLD.closed_block
         OR NEW.closed_tx_hash IS DISTINCT FROM OLD.closed_tx_hash)) THEN
    RAISE EXCEPTION 'listing_chain %: values read from the chain cannot change', OLD.listing_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_listing_chain_immutable',
            HINT = 'a new listing on chain is a new listing row';
  END IF;
  RETURN NEW;
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_listing_chain_immutable
  BEFORE UPDATE ON listing_chain
  FOR EACH ROW EXECUTE FUNCTION f_listing_chain_immutable();`);
    await queryRunner.query(`-- T23 · checked at commit: the projector may write either table first
CREATE FUNCTION f_listing_active_has_chain() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_id text;
BEGIN
  IF TG_TABLE_NAME = 'listing' THEN
    v_id := NEW.id;
  ELSE
    v_id := OLD.listing_id;
  END IF;
  IF EXISTS (SELECT 1 FROM listing l
              WHERE l.id = v_id AND l.status = 'ACTIVE'
                AND NOT EXISTS (SELECT 1 FROM listing_chain c WHERE c.listing_id = l.id)) THEN
    RAISE EXCEPTION 'listing % is ACTIVE without a listing_chain row', v_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_listing_active_has_chain',
            HINT = 'ACTIVE is set by the projector from CouponListed, with the chain row';
  END IF;
  RETURN NULL;
END $$;`);
    await queryRunner.query(`CREATE CONSTRAINT TRIGGER trg_listing_active_has_chain
  AFTER INSERT OR UPDATE OF status ON listing
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION f_listing_active_has_chain();`);
    await queryRunner.query(`CREATE CONSTRAINT TRIGGER trg_listing_active_has_chain
  AFTER DELETE ON listing_chain
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION f_listing_active_has_chain();`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP TRIGGER trg_listing_active_has_chain ON listing_chain;`,
    );
    await queryRunner.query(
      `DROP TRIGGER trg_listing_active_has_chain ON listing;`,
    );
    await queryRunner.query(`DROP FUNCTION f_listing_active_has_chain();`);
    await queryRunner.query(
      `DROP TRIGGER trg_listing_chain_immutable ON listing_chain;`,
    );
    await queryRunner.query(`DROP FUNCTION f_listing_chain_immutable();`);
    await queryRunner.query(
      `DROP TRIGGER trg_listing_item_count ON listing_item;`,
    );
    await queryRunner.query(`DROP TRIGGER trg_listing_item_count ON listing;`);
    await queryRunner.query(`DROP FUNCTION f_listing_item_count();`);
    await queryRunner.query(
      `DROP TRIGGER trg_listing_item_max ON listing_item;`,
    );
    await queryRunner.query(`DROP FUNCTION f_listing_item_max();`);
    await queryRunner.query(
      `DROP TRIGGER trg_listing_item_valid ON listing_item;`,
    );
    await queryRunner.query(`DROP FUNCTION f_listing_item_valid();`);
    await queryRunner.query(
      `ALTER TABLE listing_chain DROP CONSTRAINT ck_listing_chain_id_uint256;`,
    );
    await queryRunner.query(
      `ALTER TABLE listing DROP CONSTRAINT ck_listing_unit_price_uint256;`,
    );
    await queryRunner.query(`DROP INDEX uq_listing_inflight;`);
  }
}
