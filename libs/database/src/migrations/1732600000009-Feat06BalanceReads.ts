import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Ported 1:1 from legacy-python/migrations/versions/0009_feat06_balance_reads.py
 * (SQL captured via `alembic upgrade/downgrade --sql`, PostgreSQL dialect).
 */
export class Feat06BalanceReads1732600000009 implements MigrationInterface {
  name = 'Feat06BalanceReads1732600000009';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`-- Expired at p_at, per NewPointToken v3: D (4) at exactly expire; A, B, C (1-3) only after it.
CREATE FUNCTION f_point_lot_expired(p_business smallint, p_expire timestamptz, p_at timestamptz)
RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT p_at > p_expire OR (p_at = p_expire AND p_business = 4)
$$;`);
    await queryRunner.query(`CREATE FUNCTION f_expiry_forecast(p_point_type_id text, p_holder_kind text, p_holder_id text,
                                  p_as_of timestamptz, p_horizon_days integer)
RETURNS TABLE (expires_on date, amount numeric) LANGUAGE sql STABLE AS $$
  SELECT (l.expire_at AT TIME ZONE 'UTC')::date, sum(b.amount::numeric)
    FROM point_lot_balance b
    JOIN point_lot l USING (point_type_id, lot_key)
    LEFT JOIN point_type_chain c ON c.point_type_id = b.point_type_id
   WHERE b.point_type_id = p_point_type_id
     AND b.holder_kind = p_holder_kind AND b.holder_id = p_holder_id
     AND b.amount <> '0'
     AND NOT f_point_lot_expired(c.business_model, l.expire_at, p_as_of)
     AND l.expire_at <= p_as_of + make_interval(days => p_horizon_days)
   GROUP BY 1
   ORDER BY 1
$$;`);
    await queryRunner.query(`CREATE FUNCTION f_expired_total(p_point_type_id text, p_as_of timestamptz)
RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT coalesce(sum(b.amount::numeric), 0)
    FROM point_lot_balance b
    JOIN point_lot l USING (point_type_id, lot_key)
    LEFT JOIN point_type_chain c ON c.point_type_id = b.point_type_id
   WHERE b.point_type_id = p_point_type_id
     AND f_point_lot_expired(c.business_model, l.expire_at, p_as_of)
$$;`);
    await queryRunner.query(`CREATE FUNCTION f_notice_not_expired() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_expire timestamptz; v_business smallint;
BEGIN
  SELECT l.expire_at, c.business_model INTO v_expire, v_business
    FROM point_lot l LEFT JOIN point_type_chain c ON c.point_type_id = l.point_type_id
   WHERE l.point_type_id = NEW.point_type_id AND l.lot_key = NEW.lot_key;
  IF f_point_lot_expired(v_business, v_expire, NEW.notified_at) THEN
    RAISE EXCEPTION 'lot % of % expired at %, too late to warn about it',
      NEW.lot_key, NEW.point_type_id, v_expire
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_notice_not_expired';
  END IF;
  RETURN NEW;
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_notice_not_expired
  BEFORE INSERT ON expiry_notice
  FOR EACH ROW EXECUTE FUNCTION f_notice_not_expired();`);
    await queryRunner.query(`CREATE FUNCTION f_watermark_monotonic() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.last_block < OLD.last_block THEN
    RAISE EXCEPTION 'projection watermark cannot move back from % to %',
      OLD.last_block, NEW.last_block
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_watermark_monotonic',
            HINT = 'a projection that moves back means a replay the read side should not see';
  END IF;
  RETURN NEW;
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_watermark_monotonic
  BEFORE UPDATE ON projection_watermark
  FOR EACH ROW EXECUTE FUNCTION f_watermark_monotonic();`);
    await queryRunner.query(`CREATE OR REPLACE FUNCTION f_available_points(p_point_type_id text, p_holder_kind text,
                                              p_holder_id text, p_at timestamptz)
RETURNS numeric LANGUAGE plpgsql STABLE AS $$
DECLARE v_total numeric; v_held numeric;
BEGIN
  IF p_holder_kind = 'CUSTOMER' THEN
    SELECT coalesce(sum(b.amount::numeric), 0) INTO v_total
      FROM point_lot_balance b
      JOIN point_lot l USING (point_type_id, lot_key)
      LEFT JOIN point_type_chain c ON c.point_type_id = b.point_type_id
     WHERE b.point_type_id = p_point_type_id
       AND b.holder_kind = 'CUSTOMER' AND b.holder_id = p_holder_id
       AND f_point_lot_active(c.business_model, l.start_at, l.expire_at, p_at);
  ELSE
    SELECT coalesce(sum(amount::numeric), 0) INTO v_total
      FROM point_inventory
     WHERE point_type_id = p_point_type_id
       AND holder_kind = p_holder_kind AND holder_id = p_holder_id;
  END IF;

  SELECT coalesce(sum(amount::numeric), 0) INTO v_held
    FROM reservation
   WHERE subject_type = 'POINT_BALANCE' AND released_at IS NULL
     AND subject_id = p_point_type_id || '|' || p_holder_kind || '|' || p_holder_id;

  RETURN greatest(v_total - v_held, 0);
END $$;`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE OR REPLACE FUNCTION f_available_points(p_point_type_id text, p_holder_kind text,
                                              p_holder_id text, p_at timestamptz)
RETURNS numeric LANGUAGE plpgsql STABLE AS $$
DECLARE v_total numeric; v_held numeric;
BEGIN
  IF p_holder_kind = 'CUSTOMER' THEN
    SELECT coalesce(sum(b.amount::numeric), 0) INTO v_total
      FROM point_lot_balance b
      JOIN point_lot l USING (point_type_id, lot_key)
      LEFT JOIN point_type_chain c ON c.point_type_id = b.point_type_id
     WHERE b.point_type_id = p_point_type_id
       AND b.holder_kind = 'CUSTOMER' AND b.holder_id = p_holder_id
       AND f_point_lot_active(c.business_model, l.start_at, l.expire_at, p_at);
  ELSE
    SELECT coalesce(sum(amount::numeric), 0) INTO v_total
      FROM point_inventory
     WHERE point_type_id = p_point_type_id
       AND holder_kind = p_holder_kind AND holder_id = p_holder_id;
  END IF;

  SELECT coalesce(sum(amount::numeric), 0) INTO v_held
    FROM reservation
   WHERE subject_type = 'POINT_BALANCE' AND released_at IS NULL
     AND subject_id = p_point_type_id || '|' || p_holder_kind || '|' || p_holder_id;

  RETURN v_total - v_held;
END $$;`);
    await queryRunner.query(
      `DROP TRIGGER trg_watermark_monotonic ON projection_watermark;`,
    );
    await queryRunner.query(`DROP FUNCTION f_watermark_monotonic();`);
    await queryRunner.query(
      `DROP TRIGGER trg_notice_not_expired ON expiry_notice;`,
    );
    await queryRunner.query(`DROP FUNCTION f_notice_not_expired();`);
    await queryRunner.query(
      `DROP FUNCTION f_expired_total(text, timestamptz);`,
    );
    await queryRunner.query(
      `DROP FUNCTION f_expiry_forecast(text, text, text, timestamptz, integer);`,
    );
    await queryRunner.query(
      `DROP FUNCTION f_point_lot_expired(smallint, timestamptz, timestamptz);`,
    );
  }
}
