import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Ported 1:1 from legacy-python/migrations/versions/0010_feat07_coupon_type.py
 * (SQL captured via `alembic upgrade/downgrade --sql`, PostgreSQL dialect).
 */
export class Feat07CouponType1732600000010 implements MigrationInterface {
  name = 'Feat07CouponType1732600000010';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE coupon_type ADD COLUMN name_normalized TEXT;`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_type ADD COLUMN starts_at TIMESTAMP WITH TIME ZONE DEFAULT now();`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_type ADD COLUMN issued_count INTEGER DEFAULT '0' NOT NULL;`,
    );
    await queryRunner.query(`UPDATE coupon_type
   SET name_normalized = lower(trim(name)),
       starts_at = created_at,
       issued_count = (SELECT count(*) FROM coupon_code c
                        WHERE c.coupon_type_id = coupon_type.id AND c.state <> 'VOIDED');`);
    await queryRunner.query(
      `ALTER TABLE coupon_type ALTER COLUMN name_normalized SET NOT NULL;`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_type ALTER COLUMN starts_at SET NOT NULL;`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_type ADD CONSTRAINT ck_coupon_type_name_normalized CHECK (name_normalized = lower(trim(name)));`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_type ADD CONSTRAINT ck_coupon_type_window CHECK (expires_at > starts_at);`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_type ADD CONSTRAINT ck_coupon_type_within_supply CHECK (issued_count >= 0 AND issued_count <= total_supply);`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX uq_coupon_type_name ON coupon_type (merchant_id, name_normalized) WHERE status <> 'FAILED';`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX uq_coupon_deploy_inflight ON operation (subject_id) WHERE kind = 'COUPON_TYPE_CREATE' AND status NOT IN ('FINALIZED', 'CHAIN_REVERTED');`,
    );
    await queryRunner.query(`ALTER TABLE coupon_type ADD CONSTRAINT ck_coupon_type_face_value_uint256
  CHECK (f_is_uint256(face_value, false));`);
    await queryRunner.query(`ALTER TABLE coupon_type_chain ADD CONSTRAINT ck_coupon_type_chain_type_id_uint256
  CHECK (f_is_uint256(chain_type_id, false));`);
    await queryRunner.query(`ALTER TABLE coupon_code ADD CONSTRAINT ck_code_ref_derived
  CHECK (code_ref = '0x' || encode(sha256(convert_to(id, 'UTF8')), 'hex'));`);
    await queryRunner.query(`CREATE TRIGGER trg_coupon_type_merchant_active
  BEFORE INSERT ON coupon_type
  FOR EACH ROW EXECUTE FUNCTION f_merchant_must_be_active();`);
    await queryRunner.query(`CREATE FUNCTION f_coupon_chain_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.coupon_type_id IS DISTINCT FROM OLD.coupon_type_id
     OR NEW.contract_address IS DISTINCT FROM OLD.contract_address
     OR NEW.chain_type_id IS DISTINCT FROM OLD.chain_type_id
     OR NEW.deployed_block IS DISTINCT FROM OLD.deployed_block
     OR NEW.deployed_tx_hash IS DISTINCT FROM OLD.deployed_tx_hash THEN
    RAISE EXCEPTION 'coupon_type_chain %: values read from the chain cannot change',
      OLD.coupon_type_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_coupon_chain_immutable',
            HINT = 'a new deployment is a new coupon_type row, not an edit of this one';
  END IF;
  RETURN NEW;
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_coupon_chain_immutable
  BEFORE UPDATE ON coupon_type_chain
  FOR EACH ROW EXECUTE FUNCTION f_coupon_chain_immutable();`);
    await queryRunner.query(`-- T20 · checked at commit: the projector may write either table first
CREATE FUNCTION f_coupon_live_has_chain() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_id text;
BEGIN
  IF TG_TABLE_NAME = 'coupon_type' THEN
    v_id := NEW.id;
  ELSE
    v_id := OLD.coupon_type_id;
  END IF;
  IF EXISTS (SELECT 1 FROM coupon_type t
              WHERE t.id = v_id AND t.status = 'LIVE'
                AND NOT EXISTS (SELECT 1 FROM coupon_type_chain c
                                 WHERE c.coupon_type_id = t.id)) THEN
    RAISE EXCEPTION 'coupon_type % is LIVE without a coupon_type_chain row', v_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_coupon_live_has_chain',
            HINT = 'LIVE is set by the projector from CouponTypeCreated, with the chain row';
  END IF;
  RETURN NULL;
END $$;`);
    await queryRunner.query(`CREATE CONSTRAINT TRIGGER trg_coupon_live_has_chain
  AFTER INSERT OR UPDATE OF status ON coupon_type
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION f_coupon_live_has_chain();`);
    await queryRunner.query(`CREATE CONSTRAINT TRIGGER trg_coupon_chain_keeps_live
  AFTER DELETE ON coupon_type_chain
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION f_coupon_live_has_chain();`);
    await queryRunner.query(`-- T7 · issued_count follows coupon_code, one UPDATE per type per statement.
-- Types are updated in id order so two statements touching the same types cannot deadlock.
CREATE FUNCTION f_coupon_issued_count() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r record;
BEGIN
  IF TG_OP = 'INSERT' THEN
    FOR r IN SELECT coupon_type_id AS id, count(*)::int AS d FROM new_rows
              WHERE state <> 'VOIDED' GROUP BY 1 ORDER BY 1 LOOP
      UPDATE coupon_type SET issued_count = issued_count + r.d WHERE id = r.id;
    END LOOP;
  ELSIF TG_OP = 'DELETE' THEN
    FOR r IN SELECT coupon_type_id AS id, count(*)::int AS d FROM old_rows
              WHERE state <> 'VOIDED' GROUP BY 1 ORDER BY 1 LOOP
      UPDATE coupon_type SET issued_count = issued_count - r.d WHERE id = r.id;
    END LOOP;
  ELSE
    FOR r IN SELECT id, sum(d)::int AS d FROM (
               SELECT coupon_type_id AS id, 1 AS d FROM new_rows WHERE state <> 'VOIDED'
               UNION ALL
               SELECT coupon_type_id, -1 FROM old_rows WHERE state <> 'VOIDED') x
              GROUP BY id HAVING sum(d) <> 0 ORDER BY id LOOP
      UPDATE coupon_type SET issued_count = issued_count + r.d WHERE id = r.id;
    END LOOP;
  END IF;
  RETURN NULL;
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_coupon_issued_insert
  AFTER INSERT ON coupon_code REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION f_coupon_issued_count();`);
    await queryRunner.query(`CREATE TRIGGER trg_coupon_issued_update
  AFTER UPDATE ON coupon_code REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION f_coupon_issued_count();`);
    await queryRunner.query(`CREATE TRIGGER trg_coupon_issued_delete
  AFTER DELETE ON coupon_code REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION f_coupon_issued_count();`);
    await queryRunner.query(`-- only f_coupon_issued_count (trigger depth 2) may write the counter
CREATE FUNCTION f_coupon_issued_count_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF pg_trigger_depth() < 2
     AND ((TG_OP = 'INSERT' AND NEW.issued_count <> 0)
       OR (TG_OP = 'UPDATE' AND NEW.issued_count IS DISTINCT FROM OLD.issued_count)) THEN
    RAISE EXCEPTION 'coupon_type %: issued_count is kept by the database', NEW.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_coupon_issued_count_guard',
            HINT = 'insert or void coupon_code rows instead';
  END IF;
  RETURN NEW;
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_coupon_issued_count_guard
  BEFORE INSERT OR UPDATE OF issued_count ON coupon_type
  FOR EACH ROW EXECUTE FUNCTION f_coupon_issued_count_guard();`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP TRIGGER trg_coupon_issued_count_guard ON coupon_type;`,
    );
    await queryRunner.query(`DROP FUNCTION f_coupon_issued_count_guard();`);
    await queryRunner.query(
      `DROP TRIGGER trg_coupon_issued_delete ON coupon_code;`,
    );
    await queryRunner.query(
      `DROP TRIGGER trg_coupon_issued_update ON coupon_code;`,
    );
    await queryRunner.query(
      `DROP TRIGGER trg_coupon_issued_insert ON coupon_code;`,
    );
    await queryRunner.query(`DROP FUNCTION f_coupon_issued_count();`);
    await queryRunner.query(
      `DROP TRIGGER trg_coupon_chain_keeps_live ON coupon_type_chain;`,
    );
    await queryRunner.query(
      `DROP TRIGGER trg_coupon_live_has_chain ON coupon_type;`,
    );
    await queryRunner.query(`DROP FUNCTION f_coupon_live_has_chain();`);
    await queryRunner.query(
      `DROP TRIGGER trg_coupon_chain_immutable ON coupon_type_chain;`,
    );
    await queryRunner.query(`DROP FUNCTION f_coupon_chain_immutable();`);
    await queryRunner.query(
      `DROP TRIGGER trg_coupon_type_merchant_active ON coupon_type;`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_code DROP CONSTRAINT ck_code_ref_derived;`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_type_chain DROP CONSTRAINT ck_coupon_type_chain_type_id_uint256;`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_type DROP CONSTRAINT ck_coupon_type_face_value_uint256;`,
    );
    await queryRunner.query(`DROP INDEX uq_coupon_deploy_inflight;`);
    await queryRunner.query(`DROP INDEX uq_coupon_type_name;`);
    await queryRunner.query(
      `ALTER TABLE coupon_type DROP CONSTRAINT ck_coupon_type_within_supply;`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_type DROP CONSTRAINT ck_coupon_type_window;`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_type DROP CONSTRAINT ck_coupon_type_name_normalized;`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_type DROP COLUMN issued_count;`,
    );
    await queryRunner.query(`ALTER TABLE coupon_type DROP COLUMN starts_at;`);
    await queryRunner.query(
      `ALTER TABLE coupon_type DROP COLUMN name_normalized;`,
    );
  }
}
