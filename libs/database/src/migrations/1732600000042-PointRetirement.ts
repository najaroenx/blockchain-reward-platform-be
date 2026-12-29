import { MigrationInterface, QueryRunner } from 'typeorm';

export class PointRetirement1732600000042 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE FUNCTION f_point_issuance_guard() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE op operation%ROWTYPE;
      BEGIN
        SELECT * INTO STRICT op FROM operation WHERE id = NEW.operation_id;
        IF NEW.name = 'mint' AND op.kind IN ('THB_MINT', 'COUPON_ISSUE') THEN
          RETURN NEW;
        END IF;

        PERFORM 1 FROM point_type p JOIN point_type_chain c ON c.point_type_id = p.id
         WHERE p.id = coalesce(op.payload->>'pointTypeId', op.subject_id)
           AND op.actor_scope = 'merchant:' || p.merchant_id
           AND p.status = 'LIVE' AND c.configured_block IS NOT NULL
           AND (p.business_model, p.program_start_at, p.program_expire_at, p.lot_policy)
               IS NOT DISTINCT FROM (c.business_model, c.program_start_at, c.program_expire_at, c.lot_policy)
         FOR SHARE OF p;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'Point type is not available for issuance'
            USING ERRCODE = 'check_violation', CONSTRAINT = TG_NAME;
        END IF;
        RETURN NEW;
      END $$;

      CREATE TRIGGER trg_point_issuance_guard
        BEFORE INSERT OR UPDATE OF raw_tx, name, operation_id ON operation_step
        FOR EACH ROW WHEN (NEW.name IN ('mint', 'mintInventory', 'mintLot', 'sendToCustomer'))
        EXECUTE FUNCTION f_point_issuance_guard();

      CREATE FUNCTION f_keep_point_retired() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.status <> 'RETIRED' OR NEW.retired_at IS DISTINCT FROM OLD.retired_at THEN
          RAISE EXCEPTION 'Retirement is final'
            USING ERRCODE = 'check_violation', CONSTRAINT = TG_NAME;
        END IF;
        RETURN NEW;
      END $$;

      CREATE TRIGGER trg_keep_point_retired
        BEFORE UPDATE ON point_type FOR EACH ROW WHEN (OLD.status = 'RETIRED')
        EXECUTE FUNCTION f_keep_point_retired();
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP TRIGGER trg_keep_point_retired ON point_type;
      DROP FUNCTION f_keep_point_retired();
      DROP TRIGGER trg_point_issuance_guard ON operation_step;
      DROP FUNCTION f_point_issuance_guard();
    `);
  }
}
