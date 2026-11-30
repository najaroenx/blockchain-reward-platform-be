import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Ported 1:1 from legacy-python/migrations/versions/0008_feat05_lots_inventory.py
 * (SQL captured via `alembic upgrade/downgrade --sql`, PostgreSQL dialect).
 */
export class Feat05LotsInventory1732600000008 implements MigrationInterface {
  name = 'Feat05LotsInventory1732600000008';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE point_lot (
    point_type_id TEXT NOT NULL, 
    lot_key VARCHAR(78) NOT NULL, 
    start_at TIMESTAMP WITH TIME ZONE NOT NULL, 
    expire_at TIMESTAMP WITH TIME ZONE NOT NULL, 
    chain_event_id TEXT, 
    applied_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    PRIMARY KEY (point_type_id, lot_key), 
    CONSTRAINT ck_point_lot_window CHECK (expire_at > start_at), 
    FOREIGN KEY(point_type_id) REFERENCES point_type (id), 
    FOREIGN KEY(chain_event_id) REFERENCES chain_event (id)
);`);
    await queryRunner.query(`CREATE TABLE point_lot_balance (
    point_type_id TEXT NOT NULL, 
    holder_kind VARCHAR(40) NOT NULL, 
    holder_id TEXT NOT NULL, 
    lot_key VARCHAR(78) NOT NULL, 
    amount VARCHAR(78) NOT NULL, 
    as_of_block BIGINT, 
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    PRIMARY KEY (point_type_id, holder_kind, holder_id, lot_key), 
    CONSTRAINT ck_point_lot_balance_holder_kind_enum CHECK (holder_kind IN ('MERCHANT', 'CUSTOMER')), 
    CONSTRAINT fk_point_lot_balance_lot FOREIGN KEY(point_type_id, lot_key) REFERENCES point_lot (point_type_id, lot_key)
);`);
    await queryRunner.query(`CREATE TABLE point_inventory (
    point_type_id TEXT NOT NULL, 
    holder_kind VARCHAR(40) NOT NULL, 
    holder_id TEXT NOT NULL, 
    amount VARCHAR(78) NOT NULL, 
    as_of_block BIGINT, 
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    PRIMARY KEY (point_type_id, holder_kind, holder_id), 
    CONSTRAINT ck_point_inventory_holder_kind CHECK (holder_kind = 'MERCHANT'), 
    FOREIGN KEY(point_type_id) REFERENCES point_type (id)
);`);
    await queryRunner.query(
      `ALTER TABLE point_ledger_entry ADD CONSTRAINT fk_point_ledger_lot FOREIGN KEY(point_type_id, lot_key) REFERENCES point_lot (point_type_id, lot_key);`,
    );
    await queryRunner.query(`DELETE FROM expiry_notice;`);
    await queryRunner.query(
      `ALTER TABLE expiry_notice DROP CONSTRAINT uq_notice;`,
    );
    await queryRunner.query(`ALTER TABLE expiry_notice DROP COLUMN bucket_id;`);
    await queryRunner.query(
      `ALTER TABLE expiry_notice ADD COLUMN point_type_id TEXT NOT NULL;`,
    );
    await queryRunner.query(
      `ALTER TABLE expiry_notice ADD COLUMN holder_kind VARCHAR(40) NOT NULL;`,
    );
    await queryRunner.query(
      `ALTER TABLE expiry_notice ADD COLUMN holder_id TEXT NOT NULL;`,
    );
    await queryRunner.query(
      `ALTER TABLE expiry_notice ADD COLUMN lot_key VARCHAR(78) NOT NULL;`,
    );
    await queryRunner.query(
      `ALTER TABLE expiry_notice ADD CONSTRAINT fk_expiry_notice_lot_balance FOREIGN KEY(point_type_id, holder_kind, holder_id, lot_key) REFERENCES point_lot_balance (point_type_id, holder_kind, holder_id, lot_key) ON DELETE CASCADE;`,
    );
    await queryRunner.query(
      `ALTER TABLE expiry_notice ADD CONSTRAINT uq_notice UNIQUE (point_type_id, holder_kind, holder_id, lot_key, threshold_days);`,
    );
    await queryRunner.query(`DROP TABLE point_balance_bucket;`);
    await queryRunner.query(`ALTER TABLE point_lot ADD CONSTRAINT ck_point_lot_key_format
  CHECK (lot_key = 'A' OR f_is_uint256(lot_key, false));`);
    await queryRunner.query(`ALTER TABLE point_lot_balance ADD CONSTRAINT ck_point_lot_balance_amount_uint256
  CHECK (f_is_uint256(amount, false));`);
    await queryRunner.query(`ALTER TABLE point_inventory ADD CONSTRAINT ck_point_inventory_amount_uint256
  CHECK (f_is_uint256(amount, false));`);
    await queryRunner.query(`-- Active at p_at, per NewPointToken v3: A, B, C (1-3) still Active at exactly expire; D (4) not.
CREATE FUNCTION f_point_lot_active(p_business smallint, p_start timestamptz,
                                   p_expire timestamptz, p_at timestamptz)
RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT p_start <= p_at
     AND (p_at < p_expire OR (p_at = p_expire AND p_business IS DISTINCT FROM 4))
$$;`);
    await queryRunner.query(`-- Sort key of a lot: A first (it is the only lot of its token), then the lot id as a number.
CREATE FUNCTION f_point_lot_order(p_lot_key text) RETURNS numeric
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN p_lot_key = 'A' THEN -1 ELSE p_lot_key::numeric END
$$;`);
    await queryRunner.query(`CREATE FUNCTION f_available_points(p_point_type_id text, p_holder_kind text,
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
    await queryRunner.query(`CREATE FUNCTION f_points_fefo(p_point_type_id text, p_holder_kind text,
                              p_holder_id text, p_at timestamptz)
RETURNS TABLE (ord bigint, lot_key text, amount numeric, expire_at timestamptz)
LANGUAGE sql STABLE AS $$
  SELECT row_number() OVER (ORDER BY l.expire_at, f_point_lot_order(l.lot_key)),
         l.lot_key, b.amount::numeric, l.expire_at
    FROM point_lot_balance b
    JOIN point_lot l USING (point_type_id, lot_key)
    LEFT JOIN point_type_chain c ON c.point_type_id = b.point_type_id
   WHERE b.point_type_id = p_point_type_id
     AND b.holder_kind = p_holder_kind AND b.holder_id = p_holder_id
     AND b.amount <> '0'
     AND f_point_lot_active(c.business_model, l.start_at, l.expire_at, p_at)
   ORDER BY 1
$$;`);
    await queryRunner.query(`CREATE FUNCTION f_point_reservation_balance() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_pt text; v_kind text; v_holder text; v_avail numeric;
BEGIN
  IF NEW.subject_type <> 'POINT_BALANCE' THEN RETURN NEW; END IF;
  -- A malformed amount or subject is ck_reservation_amount_uint256's and
  -- ck_reservation_point_subject's to reject, with their own names.
  IF NOT f_is_uint256(NEW.amount, true)
     OR NEW.subject_id !~ '^[^|]+\\|(MERCHANT|CUSTOMER)\\|[^|]+$' THEN
    RETURN NEW;
  END IF;
  v_pt     := split_part(NEW.subject_id, '|', 1);
  v_kind   := split_part(NEW.subject_id, '|', 2);
  v_holder := split_part(NEW.subject_id, '|', 3);

  IF NOT EXISTS (SELECT 1 FROM point_type WHERE id = v_pt) THEN
    RAISE EXCEPTION 'reservation %: point type % does not exist', NEW.id, v_pt
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_point_reservation_balance';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.subject_id, 0));
  v_avail := f_available_points(v_pt, v_kind, v_holder, now());
  IF NEW.amount::numeric > v_avail THEN
    RAISE EXCEPTION 'reservation %: % needs %, % available', NEW.id, NEW.subject_id,
      NEW.amount, v_avail
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_point_reservation_balance';
  END IF;
  RETURN NEW;
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_point_reservation_balance
  BEFORE INSERT ON reservation
  FOR EACH ROW EXECUTE FUNCTION f_point_reservation_balance();`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP TRIGGER trg_point_reservation_balance ON reservation;`,
    );
    await queryRunner.query(`DROP FUNCTION f_point_reservation_balance();`);
    await queryRunner.query(
      `DROP FUNCTION f_points_fefo(text, text, text, timestamptz);`,
    );
    await queryRunner.query(
      `DROP FUNCTION f_available_points(text, text, text, timestamptz);`,
    );
    await queryRunner.query(`DROP FUNCTION f_point_lot_order(text);`);
    await queryRunner.query(
      `DROP FUNCTION f_point_lot_active(smallint, timestamptz, timestamptz, timestamptz);`,
    );
    await queryRunner.query(`CREATE TABLE point_balance_bucket (
    id TEXT NOT NULL, 
    point_type_id TEXT NOT NULL, 
    holder_kind VARCHAR(40) NOT NULL, 
    holder_id TEXT NOT NULL, 
    epoch_index INTEGER NOT NULL, 
    amount VARCHAR(78) NOT NULL, 
    received_at TIMESTAMP WITH TIME ZONE NOT NULL, 
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL, 
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_point_bucket_holder_kind_enum CHECK (holder_kind IN ('MERCHANT', 'CUSTOMER')), 
    CONSTRAINT ck_point_bucket_epoch_nonneg CHECK (epoch_index >= 0), 
    CONSTRAINT ck_bucket_expiry CHECK (expires_at > received_at), 
    CONSTRAINT uq_bucket UNIQUE (point_type_id, holder_kind, holder_id, epoch_index), 
    FOREIGN KEY(point_type_id) REFERENCES point_type (id)
);`);
    await queryRunner.query(`DELETE FROM expiry_notice;`);
    await queryRunner.query(
      `ALTER TABLE expiry_notice DROP CONSTRAINT uq_notice;`,
    );
    await queryRunner.query(
      `ALTER TABLE expiry_notice DROP CONSTRAINT fk_expiry_notice_lot_balance;`,
    );
    await queryRunner.query(`ALTER TABLE expiry_notice DROP COLUMN lot_key;`);
    await queryRunner.query(`ALTER TABLE expiry_notice DROP COLUMN holder_id;`);
    await queryRunner.query(
      `ALTER TABLE expiry_notice DROP COLUMN holder_kind;`,
    );
    await queryRunner.query(
      `ALTER TABLE expiry_notice DROP COLUMN point_type_id;`,
    );
    await queryRunner.query(
      `ALTER TABLE expiry_notice ADD COLUMN bucket_id TEXT NOT NULL;`,
    );
    await queryRunner.query(
      `ALTER TABLE expiry_notice ADD CONSTRAINT expiry_notice_bucket_id_fkey FOREIGN KEY(bucket_id) REFERENCES point_balance_bucket (id) ON DELETE CASCADE;`,
    );
    await queryRunner.query(
      `ALTER TABLE expiry_notice ADD CONSTRAINT uq_notice UNIQUE (bucket_id, threshold_days);`,
    );
    await queryRunner.query(
      `ALTER TABLE point_ledger_entry DROP CONSTRAINT fk_point_ledger_lot;`,
    );
    await queryRunner.query(`DROP TABLE point_inventory;`);
    await queryRunner.query(`DROP TABLE point_lot_balance;`);
    await queryRunner.query(`DROP TABLE point_lot;`);
  }
}
