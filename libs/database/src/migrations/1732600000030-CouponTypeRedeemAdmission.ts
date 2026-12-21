import { MigrationInterface, QueryRunner } from 'typeorm';

export class CouponTypeRedeemAdmission1732600000030
  implements MigrationInterface
{
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE operation ADD CONSTRAINT ck_coupon_type_redeem_payload CHECK (
        kind <> 'COUPON_REDEEM' OR (payload->>'method') IS DISTINCT FROM 'redeemFrom'
        OR (
          subject_id IS NOT NULL
          AND actor_scope ~ '^(merchant|customer):.+$'
          AND json_typeof(payload->'amount') = 'string' AND payload->>'amount' = '1'
          AND json_typeof(payload->'chainId') = 'string' AND f_is_uint256(payload->>'chainId', true)
          AND json_typeof(payload->'typeId') = 'string' AND f_is_uint256(payload->>'typeId', true)
          AND payload->>'couponContractAddress' ~ '^0x[0-9a-f]{40}$'
          AND (payload->>'couponContractAddress') <> '0x' || repeat('0', 40)
          AND payload->>'walletAddress' ~ '^0x[0-9a-f]{40}$'
          AND (payload->>'walletAddress') <> '0x' || repeat('0', 40)
        ) IS TRUE
      );

      DROP TRIGGER trg_redeem_admissible ON operation;
      CREATE TRIGGER trg_redeem_admissible
        BEFORE INSERT OR UPDATE OF kind, subject_id, actor_scope, payload ON operation
        FOR EACH ROW WHEN ((NEW.payload->>'method') IS DISTINCT FROM 'redeemFrom')
        EXECUTE FUNCTION f_redeem_admissible();
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      LOCK TABLE operation IN ACCESS EXCLUSIVE MODE;
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM operation WHERE kind = 'COUPON_REDEEM' AND payload->>'method' = 'redeemFrom'
        ) THEN
          RAISE EXCEPTION 'Coupon type redemption operations exist. Disable admission and preserve their history.'
            USING ERRCODE = 'check_violation';
        END IF;
      END $$;

      DROP TRIGGER trg_redeem_admissible ON operation;
      CREATE TRIGGER trg_redeem_admissible
        BEFORE INSERT OR UPDATE OF kind, subject_id, actor_scope ON operation
        FOR EACH ROW EXECUTE FUNCTION f_redeem_admissible();
      ALTER TABLE operation DROP CONSTRAINT ck_coupon_type_redeem_payload;
    `);
  }
}
