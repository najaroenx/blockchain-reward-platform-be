import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Ported 1:1 from legacy-python/migrations/versions/0004_feat02_customer_otp.py
 * (SQL captured via `alembic upgrade/downgrade --sql`, PostgreSQL dialect).
 */
export class Feat02CustomerOtp1732600000004 implements MigrationInterface {
  name = 'Feat02CustomerOtp1732600000004';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE otp_challenge ADD CONSTRAINT uq_challenge_id_phone UNIQUE (id, phone_e164);`,
    );
    await queryRunner.query(
      `ALTER TABLE customer ADD COLUMN verified_challenge_id TEXT NOT NULL;`,
    );
    await queryRunner.query(
      `ALTER TABLE customer ADD CONSTRAINT uq_customer_challenge UNIQUE (verified_challenge_id);`,
    );
    await queryRunner.query(
      `ALTER TABLE customer ADD CONSTRAINT fk_customer_verified_challenge FOREIGN KEY(verified_challenge_id, phone_e164) REFERENCES otp_challenge (id, phone_e164);`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX uq_challenge_live ON otp_challenge (phone_e164) WHERE status = 'PENDING';`,
    );
    await queryRunner.query(`DROP INDEX uq_provision_inflight;`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX uq_provision_inflight ON operation (kind, subject_id) WHERE kind IN ('MERCHANT_PROVISION', 'CUSTOMER_PROVISION') AND status NOT IN ('FINALIZED', 'CHAIN_REVERTED');`,
    );
    await queryRunner.query(
      `ALTER TABLE customer ADD CONSTRAINT ck_customer_phone_e164 CHECK (phone_e164 ~ '^\\+[1-9][0-9]{7,14}$');`,
    );
    await queryRunner.query(
      `ALTER TABLE otp_challenge ADD CONSTRAINT ck_otp_challenge_phone_e164 CHECK (phone_e164 ~ '^\\+[1-9][0-9]{7,14}$');`,
    );
    await queryRunner.query(
      `ALTER TABLE phone_throttle ADD CONSTRAINT ck_phone_throttle_phone_e164 CHECK (phone_e164 ~ '^\\+[1-9][0-9]{7,14}$');`,
    );
    await queryRunner.query(
      `ALTER TABLE otp_challenge ADD CONSTRAINT ck_otp_challenge_pepper_ref CHECK (pepper_ref ~ '^kms://');`,
    );
    await queryRunner.query(
      `ALTER TABLE wallet ADD CONSTRAINT ck_wallet_kms_key_ref CHECK (kms_key_ref ~ '^kms://[A-Za-z0-9/_.:+=-]+$');`,
    );
    await queryRunner.query(`CREATE FUNCTION f_otp_challenge_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.phone_e164 <> OLD.phone_e164
     OR NEW.code_hash <> OLD.code_hash
     OR NEW.pepper_ref <> OLD.pepper_ref
     OR NEW.expires_at <> OLD.expires_at THEN
    RAISE EXCEPTION 'challenge %: phone, code_hash, pepper_ref, expires_at are fixed', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_otp_challenge_guard',
            HINT = 'F7 · the legacy system overwrote the phone from the request body';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'PENDING'  AND NEW.status IN ('VERIFIED', 'EXPIRED', 'LOCKED'))
    OR (OLD.status = 'VERIFIED' AND NEW.status IN ('CONSUMED', 'EXPIRED'))
  ) THEN
    RAISE EXCEPTION 'challenge %: status cannot move from % to %', OLD.id, OLD.status, NEW.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_otp_challenge_guard';
  END IF;
  RETURN NEW;
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_otp_challenge_guard
  BEFORE UPDATE ON otp_challenge
  FOR EACH ROW EXECUTE FUNCTION f_otp_challenge_guard();`);
    await queryRunner.query(`CREATE FUNCTION f_customer_from_verified_challenge() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_status text;
BEGIN
  IF NEW.verified_challenge_id IS NULL THEN
    RAISE EXCEPTION 'customer % has no verified_challenge_id', NEW.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_customer_from_verified_challenge',
            HINT = 'F7 · a customer exists only through a verified challenge';
  END IF;
  SELECT status INTO v_status FROM otp_challenge WHERE id = NEW.verified_challenge_id;
  IF v_status IS DISTINCT FROM 'VERIFIED' THEN
    RAISE EXCEPTION 'challenge % is %, only a VERIFIED challenge can register a customer',
      NEW.verified_challenge_id, coalesce(v_status, 'missing')
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_customer_from_verified_challenge',
            HINT = 'F7 · the phone must come from a verified challenge, not from the request';
  END IF;
  RETURN NEW;
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_customer_from_verified_challenge
  BEFORE INSERT ON customer
  FOR EACH ROW EXECUTE FUNCTION f_customer_from_verified_challenge();`);
    await queryRunner.query(`CREATE FUNCTION f_customer_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.phone_e164 <> OLD.phone_e164
     OR NEW.phone_verified_at <> OLD.phone_verified_at
     OR NEW.verified_challenge_id <> OLD.verified_challenge_id THEN
    RAISE EXCEPTION 'customer %: phone and its verification cannot change; verify the new phone',
      OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_customer_guard';
  END IF;
  RETURN NEW;
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_customer_guard
  BEFORE UPDATE ON customer
  FOR EACH ROW EXECUTE FUNCTION f_customer_guard();`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TRIGGER trg_customer_guard ON customer;`);
    await queryRunner.query(`DROP FUNCTION f_customer_guard();`);
    await queryRunner.query(
      `DROP TRIGGER trg_customer_from_verified_challenge ON customer;`,
    );
    await queryRunner.query(
      `DROP FUNCTION f_customer_from_verified_challenge();`,
    );
    await queryRunner.query(
      `DROP TRIGGER trg_otp_challenge_guard ON otp_challenge;`,
    );
    await queryRunner.query(`DROP FUNCTION f_otp_challenge_guard();`);
    await queryRunner.query(
      `ALTER TABLE wallet DROP CONSTRAINT ck_wallet_kms_key_ref;`,
    );
    await queryRunner.query(
      `ALTER TABLE otp_challenge DROP CONSTRAINT ck_otp_challenge_pepper_ref;`,
    );
    await queryRunner.query(
      `ALTER TABLE phone_throttle DROP CONSTRAINT ck_phone_throttle_phone_e164;`,
    );
    await queryRunner.query(
      `ALTER TABLE otp_challenge DROP CONSTRAINT ck_otp_challenge_phone_e164;`,
    );
    await queryRunner.query(
      `ALTER TABLE customer DROP CONSTRAINT ck_customer_phone_e164;`,
    );
    await queryRunner.query(`DROP INDEX uq_provision_inflight;`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX uq_provision_inflight ON operation (subject_id) WHERE kind = 'MERCHANT_PROVISION' AND status NOT IN ('FINALIZED', 'CHAIN_REVERTED');`,
    );
    await queryRunner.query(`DROP INDEX uq_challenge_live;`);
    await queryRunner.query(
      `ALTER TABLE customer DROP CONSTRAINT fk_customer_verified_challenge;`,
    );
    await queryRunner.query(
      `ALTER TABLE customer DROP CONSTRAINT uq_customer_challenge;`,
    );
    await queryRunner.query(
      `ALTER TABLE customer DROP COLUMN verified_challenge_id;`,
    );
    await queryRunner.query(
      `ALTER TABLE otp_challenge DROP CONSTRAINT uq_challenge_id_phone;`,
    );
  }
}
