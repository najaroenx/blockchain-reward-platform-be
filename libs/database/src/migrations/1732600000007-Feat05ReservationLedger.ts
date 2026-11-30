import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Ported 1:1 from legacy-python/migrations/versions/0007_feat05_reservation_ledger.py
 * (SQL captured via `alembic upgrade/downgrade --sql`, PostgreSQL dialect).
 */
export class Feat05ReservationLedger1732600000007
  implements MigrationInterface
{
  name = 'Feat05ReservationLedger1732600000007';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE point_ledger_entry (
    id TEXT NOT NULL, 
    operation_id TEXT NOT NULL, 
    entry_seq INTEGER NOT NULL, 
    point_type_id TEXT NOT NULL, 
    holder_kind VARCHAR(40) NOT NULL, 
    holder_id TEXT NOT NULL, 
    lot_key VARCHAR(78), 
    direction VARCHAR(10) NOT NULL, 
    amount VARCHAR(78) NOT NULL, 
    chain_event_id TEXT, 
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_point_ledger_seq_min CHECK (entry_seq >= 1), 
    CONSTRAINT ck_point_ledger_holder_kind_enum CHECK (holder_kind IN ('MERCHANT', 'CUSTOMER', 'ISSUANCE', 'INVENTORY')), 
    CONSTRAINT ck_point_ledger_direction_enum CHECK (direction IN ('DEBIT', 'CREDIT')), 
    CONSTRAINT uq_point_ledger_seq UNIQUE (operation_id, entry_seq), 
    FOREIGN KEY(operation_id) REFERENCES operation (id), 
    FOREIGN KEY(point_type_id) REFERENCES point_type (id), 
    FOREIGN KEY(chain_event_id) REFERENCES chain_event (id)
);`);
    await queryRunner.query(
      `ALTER TABLE ledger_entry DROP CONSTRAINT ck_ledger_entry_holder_kind_enum;`,
    );
    await queryRunner.query(
      `ALTER TABLE ledger_entry DROP CONSTRAINT ck_ledger_entry_direction_enum;`,
    );
    await queryRunner.query(
      `ALTER TABLE ledger_entry DROP COLUMN point_type_id;`,
    );
    await queryRunner.query(
      `ALTER TABLE ledger_entry DROP COLUMN holder_kind;`,
    );
    await queryRunner.query(`ALTER TABLE ledger_entry DROP COLUMN holder_id;`);
    await queryRunner.query(`ALTER TABLE ledger_entry DROP COLUMN direction;`);
    await queryRunner.query(
      `ALTER TABLE ledger_entry DROP COLUMN chain_event_id;`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX uq_reservation_exclusive ON reservation (subject_type, subject_id) WHERE released_at IS NULL AND subject_type IN ('COUPON_UNIT', 'LISTING', 'ESCROW');`,
    );
    await queryRunner.query(
      `ALTER TABLE reservation ADD CONSTRAINT ck_reservation_point_subject CHECK (subject_type <> 'POINT_BALANCE' OR subject_id ~ '^[^|]+\\|(MERCHANT|CUSTOMER)\\|[^|]+$');`,
    );
    await queryRunner.query(`-- A decimal string that is a valid uint256: digits only, no leading zero, at most 2^256 - 1.
CREATE FUNCTION f_is_uint256(p_value text, p_positive boolean) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE
    WHEN p_value IS NULL OR p_value !~ '^(0|[1-9][0-9]{0,77})$' THEN false
    WHEN p_positive AND p_value = '0' THEN false
    ELSE p_value::numeric
         <= 115792089237316195423570985008687907853269984665640564039457584007913129639935
  END
$$;`);
    await queryRunner.query(`ALTER TABLE reservation
  ADD CONSTRAINT ck_reservation_amount_uint256 CHECK (f_is_uint256(amount, true));`);
    await queryRunner.query(`ALTER TABLE point_ledger_entry
  ADD CONSTRAINT ck_point_ledger_amount_uint256 CHECK (f_is_uint256(amount, true));`);
    await queryRunner.query(`CREATE FUNCTION f_reservation_release_timing() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_status text;
BEGIN
  IF OLD.released_at IS NOT NULL THEN
    IF NEW.released_at IS DISTINCT FROM OLD.released_at THEN
      RAISE EXCEPTION 'reservation % is already released', OLD.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_reservation_release_timing';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.released_at IS NULL THEN RETURN NEW; END IF;
  SELECT status INTO v_status FROM operation WHERE id = NEW.operation_id;
  IF v_status IS DISTINCT FROM 'FINALIZED' AND v_status IS DISTINCT FROM 'CHAIN_REVERTED' THEN
    RAISE EXCEPTION 'reservation %: operation % is %, release waits until it ends',
      NEW.id, NEW.operation_id, v_status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_reservation_release_timing',
            HINT = 'MANUAL_REVIEW keeps the amount held until a person decides';
  END IF;
  RETURN NEW;
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_reservation_release_timing
  BEFORE UPDATE ON reservation
  FOR EACH ROW EXECUTE FUNCTION f_reservation_release_timing();`);
    await queryRunner.query(`CREATE FUNCTION f_point_ledger_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_op text; v_debit numeric; v_credit numeric;
BEGIN
  v_op := CASE WHEN TG_OP = 'DELETE' THEN OLD.operation_id ELSE NEW.operation_id END;
  SELECT coalesce(sum(amount::numeric) FILTER (WHERE direction = 'DEBIT'), 0),
         coalesce(sum(amount::numeric) FILTER (WHERE direction = 'CREDIT'), 0)
    INTO v_debit, v_credit
    FROM point_ledger_entry WHERE operation_id = v_op;
  IF v_debit <> v_credit THEN
    RAISE EXCEPTION 'operation %: point ledger DEBIT % <> CREDIT %', v_op, v_debit, v_credit
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_point_ledger_balanced';
  END IF;
  RETURN NULL;
END $$;`);
    await queryRunner.query(`CREATE CONSTRAINT TRIGGER trg_point_ledger_balanced
  AFTER INSERT OR UPDATE OR DELETE ON point_ledger_entry
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION f_point_ledger_balanced();`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP TRIGGER trg_point_ledger_balanced ON point_ledger_entry;`,
    );
    await queryRunner.query(`DROP FUNCTION f_point_ledger_balanced();`);
    await queryRunner.query(
      `DROP TRIGGER trg_reservation_release_timing ON reservation;`,
    );
    await queryRunner.query(`DROP FUNCTION f_reservation_release_timing();`);
    await queryRunner.query(
      `ALTER TABLE point_ledger_entry DROP CONSTRAINT ck_point_ledger_amount_uint256;`,
    );
    await queryRunner.query(
      `ALTER TABLE reservation DROP CONSTRAINT ck_reservation_amount_uint256;`,
    );
    await queryRunner.query(`DROP FUNCTION f_is_uint256(text, boolean);`);
    await queryRunner.query(
      `ALTER TABLE reservation DROP CONSTRAINT ck_reservation_point_subject;`,
    );
    await queryRunner.query(`DROP INDEX uq_reservation_exclusive;`);
    await queryRunner.query(
      `ALTER TABLE ledger_entry ADD COLUMN point_type_id TEXT;`,
    );
    await queryRunner.query(
      `ALTER TABLE ledger_entry ADD CONSTRAINT ledger_entry_point_type_id_fkey FOREIGN KEY(point_type_id) REFERENCES point_type (id);`,
    );
    await queryRunner.query(
      `ALTER TABLE ledger_entry ADD COLUMN holder_kind VARCHAR(40);`,
    );
    await queryRunner.query(
      `ALTER TABLE ledger_entry ADD COLUMN holder_id TEXT;`,
    );
    await queryRunner.query(
      `ALTER TABLE ledger_entry ADD COLUMN direction VARCHAR(40);`,
    );
    await queryRunner.query(
      `ALTER TABLE ledger_entry ADD COLUMN chain_event_id TEXT;`,
    );
    await queryRunner.query(
      `ALTER TABLE ledger_entry ADD CONSTRAINT ck_ledger_entry_holder_kind_enum CHECK (holder_kind IS NULL OR holder_kind IN ('MERCHANT', 'CUSTOMER'));`,
    );
    await queryRunner.query(
      `ALTER TABLE ledger_entry ADD CONSTRAINT ck_ledger_entry_direction_enum CHECK (direction IS NULL OR direction IN ('DEBIT', 'CREDIT'));`,
    );
    await queryRunner.query(`DROP TABLE point_ledger_entry;`);
  }
}
