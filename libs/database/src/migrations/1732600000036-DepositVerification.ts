import { MigrationInterface, QueryRunner } from 'typeorm';

export class DepositVerification1732600000036 implements MigrationInterface {
  async up(db: QueryRunner): Promise<void> {
    await db.query(`
      CREATE TABLE deposit_verification (
        deposit_id text PRIMARY KEY REFERENCES thb_deposit(id) ON DELETE CASCADE,
        checked_at timestamptz NOT NULL DEFAULT statement_timestamp(),
        receipt_id text,
        receipt jsonb,
        receipt_scope text,
        request_fingerprint text,
        rejection text,
        CHECK (rejection IS NOT NULL OR (receipt_id IS NOT NULL AND receipt IS NOT NULL))
      );
      CREATE UNIQUE INDEX uq_verified_receipt ON deposit_verification(receipt_id)
        WHERE rejection IS NULL;

      CREATE FUNCTION f_preserve_verification() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP='DELETE' AND NOT EXISTS (SELECT FROM thb_deposit WHERE id=OLD.deposit_id) THEN
          RETURN OLD;
        END IF;
        RAISE EXCEPTION 'deposit verification is immutable' USING ERRCODE='23514';
      END $$;
      CREATE TRIGGER trg_preserve_verification BEFORE UPDATE OR DELETE ON deposit_verification
        FOR EACH ROW EXECUTE FUNCTION f_preserve_verification();

      -- Freeze the BE-0802 receipt before idempotency retention can expire.
      CREATE FUNCTION f_verify_deposit(d thb_deposit) RETURNS void LANGUAGE plpgsql AS $$
      DECLARE
        k idempotency_key%ROWTYPE;
        reason text;
        body jsonb;
      BEGIN
        IF d.provider <> 'manual' THEN
          reason := CASE WHEN lower(d.provider) LIKE '%mock%' THEN 'MOCK_SOURCE' ELSE 'LEGACY_PSP' END;
        ELSE
          SELECT * INTO k FROM idempotency_key WHERE deposit_id=d.id ORDER BY id LIMIT 1;
          body := k.response_body::jsonb;
          reason := CASE
            WHEN k.id IS NULL THEN 'MISSING_RECEIPT'
            WHEN EXISTS (SELECT FROM idempotency_key WHERE deposit_id=d.id AND id<>k.id)
              OR EXISTS (SELECT FROM deposit_verification WHERE receipt_id=k.id AND rejection IS NULL)
              THEN 'REUSED_RECEIPT'
            WHEN k.scope <> 'platform:' || d.confirmed_by || ':POST:/v1/deposits' THEN 'OPERATOR_MISMATCH'
            WHEN body->>'depositId' IS DISTINCT FROM d.provider_ref THEN 'REFERENCE_MISMATCH'
            WHEN body->>'merchantId' IS DISTINCT FROM d.holder_id THEN 'MERCHANT_MISMATCH'
            WHEN body->'amountSatang' IS DISTINCT FROM to_jsonb(d.amount_satang::text)
              OR body->'amountBase' IS DISTINCT FROM to_jsonb(d.amount_base::text) THEN 'AMOUNT_MISMATCH'
            WHEN body->>'confirmedAt' IS DISTINCT FROM
              to_char(d.confirmed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') THEN 'TIME_MISMATCH'
            WHEN body->>'status' IS DISTINCT FROM 'CONFIRMED' THEN 'STATUS_MISMATCH'
            WHEN k.fingerprint <> '0x' || encode(sha256(convert_to(
              format('{"amountSatang":%s,"merchantId":%s}',to_json(d.amount_satang::text),to_json(d.holder_id)),
              'UTF8')), 'hex') THEN 'REQUEST_MISMATCH'
          END;
        END IF;
        INSERT INTO deposit_verification(deposit_id,receipt_id,receipt,receipt_scope,request_fingerprint,rejection)
          VALUES (d.id,k.id,body,k.scope,k.fingerprint,reason);
      END $$;

      CREATE FUNCTION f_check_confirmation() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP='INSERT' OR OLD.status IS DISTINCT FROM NEW.status THEN
          PERFORM f_verify_deposit(NEW);
        END IF;
        RETURN NULL;
      END $$;
      -- BE-0802 writes its acknowledgement after the deposit, in the same transaction.
      CREATE CONSTRAINT TRIGGER trg_check_confirmation AFTER INSERT OR UPDATE OF status ON thb_deposit
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.status='CONFIRMED')
        EXECUTE FUNCTION f_check_confirmation();
      DO $$ BEGIN
        PERFORM f_verify_deposit(d) FROM thb_deposit d WHERE status IN ('CONFIRMED','MINTED','REVERSED');
      END $$;

      CREATE INDEX ix_manual_confirmations ON thb_deposit(confirmed_at,id)
        WHERE provider='manual' AND status='CONFIRMED';
      CREATE INDEX ix_thb_mint_subject ON operation(subject_id) WHERE kind='THB_MINT';
    `);
  }

  async down(db: QueryRunner): Promise<void> {
    await db.query(`
      LOCK TABLE deposit_verification IN ACCESS EXCLUSIVE MODE;
      DO $$ BEGIN
        IF EXISTS (SELECT FROM deposit_verification) THEN
          RAISE EXCEPTION 'Preserve deposit verification history' USING ERRCODE='23514';
        END IF;
      END $$;
      DROP INDEX ix_thb_mint_subject;
      DROP INDEX ix_manual_confirmations;
      DROP TRIGGER trg_check_confirmation ON thb_deposit;
      DROP FUNCTION f_check_confirmation();
      DROP FUNCTION f_verify_deposit(thb_deposit);
      DROP TABLE deposit_verification;
      DROP FUNCTION f_preserve_verification();
    `);
  }
}
