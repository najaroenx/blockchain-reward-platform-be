import { MigrationInterface, QueryRunner } from 'typeorm';

const configuredBusiness = `
  (business_model = 1 AND program_start_at IS NOT NULL
    AND program_expire_at > program_start_at AND lot_policy IS NULL)
  OR (business_model = 2 AND program_start_at IS NULL
    AND program_expire_at IS NULL AND lot_policy = 'FEFO_ONLY')
  OR (business_model = 3 AND program_start_at IS NULL
    AND program_expire_at IS NULL AND lot_policy = 'USER_SELECT')
  OR (business_model = 4 AND program_start_at IS NULL
    AND program_expire_at IS NULL AND lot_policy IS NOT NULL)
`;

export class PointTypeDraftBusiness1732600000027 implements MigrationInterface {
  name = 'PointTypeDraftBusiness1732600000027';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE point_type
        ALTER COLUMN business_model DROP NOT NULL,
        DROP CONSTRAINT ck_point_type_business_config,
        ADD CONSTRAINT ck_point_type_business_config CHECK (
          (business_model IS NOT NULL AND (${configuredBusiness}))
          OR (business_model IS NULL AND status IN ('REQUESTED', 'FAILED')
            AND program_start_at IS NULL AND program_expire_at IS NULL AND lot_policy IS NULL)
        )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$
      BEGIN
        LOCK TABLE point_type IN ACCESS EXCLUSIVE MODE;
        IF EXISTS (SELECT 1 FROM point_type WHERE business_model IS NULL) THEN
          RAISE EXCEPTION 'Cannot revert migration 0027: point type drafts without business configuration exist';
        END IF;
        ALTER TABLE point_type
          ALTER COLUMN business_model SET NOT NULL,
          DROP CONSTRAINT ck_point_type_business_config,
          ADD CONSTRAINT ck_point_type_business_config CHECK (${configuredBusiness});
      END $$;
    `);
  }
}
