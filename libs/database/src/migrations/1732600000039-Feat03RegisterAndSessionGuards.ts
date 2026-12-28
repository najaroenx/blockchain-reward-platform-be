import { MigrationInterface, QueryRunner } from 'typeorm';

export class Feat03RegisterAndSessionGuards1732600000039
  implements MigrationInterface
{
  name = 'Feat03RegisterAndSessionGuards1732600000039';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE merchant_admin ALTER COLUMN merchant_id DROP NOT NULL;

      UPDATE auth_session s
         SET revoked_at = GREATEST(s.created_at, COALESCE(a.disabled_at, now())),
             revoked_reason = 'ADMIN_REVOKED'
        FROM merchant_admin a
       WHERE s.merchant_admin_id = a.id
         AND s.revoked_at IS NULL
         AND a.disabled_at IS NOT NULL;

      UPDATE auth_session s
         SET revoked_at = GREATEST(s.created_at, COALESCE(c.disabled_at, now())),
             revoked_reason = 'ADMIN_REVOKED'
        FROM customer c
       WHERE s.customer_id = c.id
         AND s.revoked_at IS NULL
         AND c.disabled_at IS NOT NULL;

      UPDATE auth_session s
         SET revoked_at = GREATEST(s.created_at, COALESCE(p.disabled_at, now())),
             revoked_reason = 'ADMIN_REVOKED'
        FROM platform_admin p
       WHERE s.platform_admin_id = p.id
         AND s.revoked_at IS NULL
         AND p.disabled_at IS NOT NULL;

      CREATE FUNCTION auth_revoke_disabled_owner()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.disabled_at IS NOT NULL THEN
          IF TG_TABLE_NAME = 'merchant_admin' THEN
            UPDATE auth_session
               SET revoked_at = GREATEST(created_at, NEW.disabled_at),
                   revoked_reason = 'ADMIN_REVOKED'
             WHERE merchant_admin_id = NEW.id
               AND revoked_at IS NULL;
          ELSIF TG_TABLE_NAME = 'customer' THEN
            UPDATE auth_session
               SET revoked_at = GREATEST(created_at, NEW.disabled_at),
                   revoked_reason = 'ADMIN_REVOKED'
             WHERE customer_id = NEW.id
               AND revoked_at IS NULL;
          ELSIF TG_TABLE_NAME = 'platform_admin' THEN
            UPDATE auth_session
               SET revoked_at = GREATEST(created_at, NEW.disabled_at),
                   revoked_reason = 'ADMIN_REVOKED'
             WHERE platform_admin_id = NEW.id
               AND revoked_at IS NULL;
          END IF;
        END IF;
        RETURN NEW;
      END $$;

      CREATE TRIGGER auth_admin_disabled
        AFTER UPDATE OF disabled_at ON merchant_admin
        FOR EACH ROW EXECUTE FUNCTION auth_revoke_disabled_owner();

      CREATE TRIGGER auth_customer_disabled
        AFTER UPDATE OF disabled_at ON customer
        FOR EACH ROW EXECUTE FUNCTION auth_revoke_disabled_owner();

      CREATE TRIGGER auth_platform_admin_disabled
        AFTER UPDATE OF disabled_at ON platform_admin
        FOR EACH ROW EXECUTE FUNCTION auth_revoke_disabled_owner();

      CREATE FUNCTION auth_require_enabled_owner()
      RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        v_disabled_at timestamptz;
      BEGIN
        IF NEW.revoked_at IS NULL
           AND num_nonnulls(NEW.merchant_admin_id, NEW.customer_id, NEW.platform_admin_id) = 1 THEN
          IF NEW.merchant_admin_id IS NOT NULL THEN
            SELECT disabled_at INTO v_disabled_at
              FROM merchant_admin
             WHERE id = NEW.merchant_admin_id
               FOR SHARE;
          ELSIF NEW.customer_id IS NOT NULL THEN
            SELECT disabled_at INTO v_disabled_at
              FROM customer
             WHERE id = NEW.customer_id
               FOR SHARE;
          ELSIF NEW.platform_admin_id IS NOT NULL THEN
            SELECT disabled_at INTO v_disabled_at
              FROM platform_admin
             WHERE id = NEW.platform_admin_id
               FOR SHARE;
          END IF;

          IF v_disabled_at IS NOT NULL THEN
            RAISE EXCEPTION 'ck_session_owner_enabled'
              USING ERRCODE = '23514',
                    CONSTRAINT = 'ck_session_owner_enabled',
                    TABLE = 'auth_session';
          END IF;
        END IF;
        RETURN NEW;
      END $$;

      CREATE TRIGGER auth_session_enabled_insert
        BEFORE INSERT ON auth_session
        FOR EACH ROW EXECUTE FUNCTION auth_require_enabled_owner();

      CREATE TRIGGER auth_session_enabled_update
        BEFORE UPDATE OF merchant_admin_id, customer_id, platform_admin_id, revoked_at ON auth_session
        FOR EACH ROW EXECUTE FUNCTION auth_require_enabled_owner();
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      LOCK TABLE auth_session, merchant_admin, customer, platform_admin IN ACCESS EXCLUSIVE MODE;
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM merchant_admin WHERE merchant_id IS NULL) THEN
          RAISE EXCEPTION 'Preserve merchant administrators without a bound merchant';
        END IF;
      END $$;

      DROP TRIGGER auth_session_enabled_update ON auth_session;
      DROP TRIGGER auth_session_enabled_insert ON auth_session;
      DROP FUNCTION auth_require_enabled_owner();

      DROP TRIGGER auth_platform_admin_disabled ON platform_admin;
      DROP TRIGGER auth_customer_disabled ON customer;
      DROP TRIGGER auth_admin_disabled ON merchant_admin;
      DROP FUNCTION auth_revoke_disabled_owner();

      ALTER TABLE merchant_admin ALTER COLUMN merchant_id SET NOT NULL;
    `);
  }
}
