import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Ported 1:1 from legacy-python/migrations/versions/0006_feat04_point_type.py
 * (SQL captured via `alembic upgrade/downgrade --sql`, PostgreSQL dialect).
 */
export class Feat04PointType1732600000006 implements MigrationInterface {
  name = 'Feat04PointType1732600000006';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE point_type DROP CONSTRAINT ck_point_type_decimals_range;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type ADD CONSTRAINT ck_point_type_decimals_fixed CHECK (decimals = 18);`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type ALTER COLUMN decimals SET DEFAULT '18';`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type ADD COLUMN name_normalized TEXT NOT NULL;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type ADD CONSTRAINT ck_point_type_name_normalized CHECK (name_normalized = lower(trim(name)));`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type ADD COLUMN business_model SMALLINT NOT NULL;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type ADD COLUMN program_start_at TIMESTAMP WITH TIME ZONE;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type ADD COLUMN program_expire_at TIMESTAMP WITH TIME ZONE;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type ADD COLUMN lot_policy VARCHAR(20);`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type ADD CONSTRAINT ck_point_type_lot_policy_enum CHECK (lot_policy IS NULL OR lot_policy IN ('FEFO_ONLY', 'USER_SELECT'));`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type ADD CONSTRAINT ck_point_type_business_config CHECK ((business_model = 1 AND program_start_at IS NOT NULL AND program_expire_at > program_start_at AND lot_policy IS NULL) OR (business_model = 2 AND program_start_at IS NULL AND program_expire_at IS NULL AND lot_policy = 'FEFO_ONLY') OR (business_model = 3 AND program_start_at IS NULL AND program_expire_at IS NULL AND lot_policy = 'USER_SELECT') OR (business_model = 4 AND program_start_at IS NULL AND program_expire_at IS NULL AND lot_policy IS NOT NULL));`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain DROP CONSTRAINT ck_point_chain_epoch_pos;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain DROP CONSTRAINT ck_point_chain_validity_pos;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain DROP COLUMN genesis_at;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain DROP COLUMN epoch_seconds;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain DROP COLUMN validity_epochs;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain ADD COLUMN business_model SMALLINT;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain ADD COLUMN program_start_at TIMESTAMP WITH TIME ZONE;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain ADD COLUMN program_expire_at TIMESTAMP WITH TIME ZONE;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain ADD COLUMN lot_policy VARCHAR(20);`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain ADD COLUMN configured_block BIGINT;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain ADD COLUMN configured_tx_hash VARCHAR(66);`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain ADD CONSTRAINT ck_point_chain_lot_policy_enum CHECK (lot_policy IS NULL OR lot_policy IN ('FEFO_ONLY', 'USER_SELECT'));`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain ADD CONSTRAINT ck_point_chain_business_config CHECK (business_model IS NULL OR ((business_model = 1 AND program_start_at IS NOT NULL AND program_expire_at > program_start_at AND lot_policy IS NULL) OR (business_model = 2 AND program_start_at IS NULL AND program_expire_at IS NULL AND lot_policy = 'FEFO_ONLY') OR (business_model = 3 AND program_start_at IS NULL AND program_expire_at IS NULL AND lot_policy = 'USER_SELECT') OR (business_model = 4 AND program_start_at IS NULL AND program_expire_at IS NULL AND lot_policy IS NOT NULL)));`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain ADD CONSTRAINT ck_point_chain_configured CHECK ((business_model IS NULL) = (configured_block IS NULL) AND (configured_block IS NULL) = (configured_tx_hash IS NULL));`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain ADD CONSTRAINT ck_point_chain_configured_after_deploy CHECK (configured_block IS NULL OR configured_block >= deployed_block);`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain ADD CONSTRAINT ck_point_chain_configured_tx_len CHECK (configured_tx_hash IS NULL OR length(configured_tx_hash) = 66);`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX uq_point_symbol ON point_type (merchant_id, symbol) WHERE status <> 'FAILED';`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX uq_point_name ON point_type (merchant_id, name_normalized) WHERE status <> 'FAILED';`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX uq_point_deploy_inflight ON operation (subject_id) WHERE kind = 'POINT_TYPE_CREATE' AND status NOT IN ('FINALIZED', 'CHAIN_REVERTED');`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type ADD CONSTRAINT ck_point_type_symbol_format CHECK (symbol ~ '^[A-Z][A-Z0-9]{1,10}$');`,
    );
    await queryRunner.query(`CREATE FUNCTION f_merchant_must_be_active() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_status text;
BEGIN
  SELECT status INTO v_status FROM merchant WHERE id = NEW.merchant_id;
  IF v_status IS DISTINCT FROM 'ACTIVE' THEN
    RAISE EXCEPTION 'merchant % is %, only an ACTIVE merchant can create %',
      NEW.merchant_id, coalesce(v_status, 'missing'), TG_TABLE_NAME
      USING ERRCODE = 'check_violation', CONSTRAINT = TG_NAME,
            HINT = 'FEAT-01 §3.4 · ACTIVE comes from the projector once provisioning is final';
  END IF;
  RETURN NEW;
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_point_type_merchant_active
  BEFORE INSERT ON point_type
  FOR EACH ROW EXECUTE FUNCTION f_merchant_must_be_active();`);
    await queryRunner.query(`CREATE FUNCTION f_point_chain_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.point_type_id IS DISTINCT FROM OLD.point_type_id
     OR NEW.contract_address IS DISTINCT FROM OLD.contract_address
     OR NEW.deployed_block IS DISTINCT FROM OLD.deployed_block
     OR NEW.deployed_tx_hash IS DISTINCT FROM OLD.deployed_tx_hash
     OR (OLD.business_model IS NOT NULL AND (
            NEW.business_model IS DISTINCT FROM OLD.business_model
         OR NEW.program_start_at IS DISTINCT FROM OLD.program_start_at
         OR NEW.program_expire_at IS DISTINCT FROM OLD.program_expire_at
         OR NEW.lot_policy IS DISTINCT FROM OLD.lot_policy
         OR NEW.configured_block IS DISTINCT FROM OLD.configured_block
         OR NEW.configured_tx_hash IS DISTINCT FROM OLD.configured_tx_hash)) THEN
    RAISE EXCEPTION 'point_type_chain %: values read from the chain cannot change',
      OLD.point_type_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_point_chain_immutable',
            HINT = 'a new deployment is a new point_type row, not an edit of this one';
  END IF;
  RETURN NEW;
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_point_chain_immutable
  BEFORE UPDATE ON point_type_chain
  FOR EACH ROW EXECUTE FUNCTION f_point_chain_immutable();`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP TRIGGER trg_point_chain_immutable ON point_type_chain;`,
    );
    await queryRunner.query(`DROP FUNCTION f_point_chain_immutable();`);
    await queryRunner.query(
      `DROP TRIGGER trg_point_type_merchant_active ON point_type;`,
    );
    await queryRunner.query(`DROP FUNCTION f_merchant_must_be_active();`);
    await queryRunner.query(
      `ALTER TABLE point_type DROP CONSTRAINT ck_point_type_symbol_format;`,
    );
    await queryRunner.query(`DROP INDEX uq_point_deploy_inflight;`);
    await queryRunner.query(`DROP INDEX uq_point_name;`);
    await queryRunner.query(`DROP INDEX uq_point_symbol;`);
    await queryRunner.query(
      `ALTER TABLE point_type_chain DROP CONSTRAINT ck_point_chain_configured_tx_len;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain DROP CONSTRAINT ck_point_chain_configured_after_deploy;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain DROP CONSTRAINT ck_point_chain_configured;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain DROP CONSTRAINT ck_point_chain_business_config;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain DROP CONSTRAINT ck_point_chain_lot_policy_enum;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain DROP COLUMN configured_tx_hash;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain DROP COLUMN configured_block;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain DROP COLUMN lot_policy;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain DROP COLUMN program_expire_at;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain DROP COLUMN program_start_at;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain DROP COLUMN business_model;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain ADD COLUMN genesis_at TIMESTAMP WITH TIME ZONE NOT NULL;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain ADD COLUMN epoch_seconds INTEGER NOT NULL;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain ADD COLUMN validity_epochs INTEGER NOT NULL;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain ADD CONSTRAINT ck_point_chain_epoch_pos CHECK (epoch_seconds > 0);`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type_chain ADD CONSTRAINT ck_point_chain_validity_pos CHECK (validity_epochs > 0);`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type DROP CONSTRAINT ck_point_type_business_config;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type DROP CONSTRAINT ck_point_type_lot_policy_enum;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type DROP CONSTRAINT ck_point_type_name_normalized;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type DROP CONSTRAINT ck_point_type_decimals_fixed;`,
    );
    await queryRunner.query(`ALTER TABLE point_type DROP COLUMN lot_policy;`);
    await queryRunner.query(
      `ALTER TABLE point_type DROP COLUMN program_expire_at;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type DROP COLUMN program_start_at;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type DROP COLUMN business_model;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type DROP COLUMN name_normalized;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type ALTER COLUMN decimals DROP DEFAULT;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_type ADD CONSTRAINT ck_point_type_decimals_range CHECK (decimals BETWEEN 0 AND 30);`,
    );
  }
}
