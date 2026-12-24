import { MigrationInterface, QueryRunner } from 'typeorm';

export class ManualDeposits1732600000035 implements MigrationInterface {
  async up(db: QueryRunner): Promise<void> {
    await db.query(`
      CREATE TABLE platform_admin (
        id text PRIMARY KEY CHECK (id LIKE 'plat_%'),
        username text NOT NULL UNIQUE CHECK (username = lower(btrim(username)) AND username <> ''),
        password_hash text NOT NULL CHECK (password_hash LIKE '$argon2id$%'),
        disabled_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE auth_session
        ADD COLUMN platform_admin_id text REFERENCES platform_admin(id),
        DROP CONSTRAINT ck_subject_matches, DROP CONSTRAINT ck_one_subject,
        ADD CONSTRAINT ck_one_subject CHECK (num_nonnulls(merchant_admin_id,customer_id,platform_admin_id)=1),
        ADD CONSTRAINT ck_subject_matches CHECK (
          (subject_kind='MERCHANT_ADMIN' AND merchant_admin_id IS NOT NULL) OR
          (subject_kind='CUSTOMER' AND customer_id IS NOT NULL) OR
          (subject_kind='PLATFORM_ADMIN' AND platform_admin_id IS NOT NULL));
      CREATE INDEX ix_session_platform_admin ON auth_session(platform_admin_id) WHERE platform_admin_id IS NOT NULL;

      ALTER TABLE thb_deposit
        ADD COLUMN confirmed_by text REFERENCES platform_admin(id),
        ALTER COLUMN expires_at DROP NOT NULL,
        DROP CONSTRAINT ck_dep_needs_webhook,
        ADD CONSTRAINT ck_dep_needs_webhook CHECK (
          CASE WHEN provider='manual' THEN
            confirmed_by IS NOT NULL AND webhook_id IS NULL AND holder_kind='MERCHANT'
            AND status IN ('CONFIRMED','MINTED','REVERSED') AND expires_at IS NULL
            AND provider_ref=id
          ELSE confirmed_by IS NULL AND expires_at IS NOT NULL AND
            (status IN ('PENDING_PAYMENT','FAILED','EXPIRED') OR webhook_id IS NOT NULL)
          END);
      DROP TRIGGER trg_deposit_status_transition ON thb_deposit;
      CREATE TRIGGER trg_deposit_status_transition BEFORE UPDATE ON thb_deposit
        FOR EACH ROW EXECUTE FUNCTION f_deposit_status_transition();
      CREATE TRIGGER trg_deposit_status_transition_insert BEFORE INSERT ON thb_deposit
        FOR EACH ROW WHEN (NEW.provider <> 'manual') EXECUTE FUNCTION f_deposit_status_transition();
      CREATE FUNCTION f_manual_deposit_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP='INSERT' THEN
          IF NEW.status <> 'CONFIRMED' OR NOT EXISTS (
            SELECT 1 FROM merchant WHERE id=NEW.holder_id AND status='ACTIVE' FOR SHARE
          ) OR NOT EXISTS (
            SELECT 1 FROM platform_admin WHERE id=NEW.confirmed_by AND disabled_at IS NULL FOR SHARE
          ) THEN
            RAISE EXCEPTION 'invalid manual confirmation' USING ERRCODE='23514';
          END IF;
        ELSIF (OLD.provider='manual' OR NEW.provider='manual') AND
          (OLD.id, OLD.provider, OLD.confirmed_by, OLD.confirmed_at, OLD.created_at)
          IS DISTINCT FROM (NEW.id, NEW.provider, NEW.confirmed_by, NEW.confirmed_at, NEW.created_at) THEN
          RAISE EXCEPTION 'manual confirmation is immutable' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER trg_manual_deposit_insert BEFORE INSERT ON thb_deposit
        FOR EACH ROW WHEN (NEW.provider='manual') EXECUTE FUNCTION f_manual_deposit_evidence();
      CREATE TRIGGER trg_manual_deposit_update BEFORE UPDATE ON thb_deposit
        FOR EACH ROW EXECUTE FUNCTION f_manual_deposit_evidence();
    `);
  }

  async down(db: QueryRunner): Promise<void> {
    await db.query(`
      LOCK TABLE thb_deposit, auth_session, platform_admin IN ACCESS EXCLUSIVE MODE;
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM platform_admin) THEN
          RAISE EXCEPTION 'Preserve platform administrator and deposit history';
        END IF;
      END $$;
      DROP TRIGGER trg_manual_deposit_update ON thb_deposit;
      DROP TRIGGER trg_manual_deposit_insert ON thb_deposit;
      DROP FUNCTION f_manual_deposit_evidence();
      DROP TRIGGER trg_deposit_status_transition_insert ON thb_deposit;
      DROP TRIGGER trg_deposit_status_transition ON thb_deposit;
      CREATE TRIGGER trg_deposit_status_transition BEFORE INSERT OR UPDATE ON thb_deposit
        FOR EACH ROW EXECUTE FUNCTION f_deposit_status_transition();
      ALTER TABLE thb_deposit DROP CONSTRAINT ck_dep_needs_webhook, DROP COLUMN confirmed_by,
        ALTER COLUMN expires_at SET NOT NULL,
        ADD CONSTRAINT ck_dep_needs_webhook CHECK (status IN ('PENDING_PAYMENT','FAILED','EXPIRED') OR webhook_id IS NOT NULL);
      ALTER TABLE auth_session DROP CONSTRAINT ck_one_subject, DROP CONSTRAINT ck_subject_matches,
        DROP COLUMN platform_admin_id,
        ADD CONSTRAINT ck_one_subject CHECK (num_nonnulls(merchant_admin_id, customer_id)=1),
        ADD CONSTRAINT ck_subject_matches CHECK (
          (subject_kind='MERCHANT_ADMIN' AND merchant_admin_id IS NOT NULL) OR
          (subject_kind='CUSTOMER' AND customer_id IS NOT NULL));
      DROP TABLE platform_admin;
    `);
  }
}
