import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Ported 1:1 from legacy-python/migrations/versions/0014_feat11_redeem.py
 * (SQL captured via `alembic upgrade/downgrade --sql`, PostgreSQL dialect).
 */
export class Feat11Redeem1732600000014 implements MigrationInterface {
  name = 'Feat11Redeem1732600000014';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE escrow ADD COLUMN chain_escrow_id VARCHAR(78) NOT NULL;`,
    );
    await queryRunner.query(
      `ALTER TABLE escrow ADD COLUMN purchase_id TEXT NOT NULL;`,
    );
    await queryRunner.query(
      `ALTER TABLE escrow ADD CONSTRAINT fk_escrow_purchase FOREIGN KEY(purchase_id) REFERENCES purchase (id);`,
    );
    await queryRunner.query(
      `ALTER TABLE escrow ADD CONSTRAINT uq_escrow_chain UNIQUE (contract_address, chain_escrow_id);`,
    );
    await queryRunner.query(
      `ALTER TABLE escrow ADD CONSTRAINT uq_escrow_purchase UNIQUE (purchase_id);`,
    );
    await queryRunner.query(
      `ALTER TABLE escrow ADD CONSTRAINT ck_escrow_closed CHECK ((remaining_amount = '0') = (NOT active));`,
    );
    await queryRunner.query(`ALTER TABLE escrow
  ADD CONSTRAINT ck_escrow_total_uint256 CHECK (f_is_uint256(total_amount, true)),
  ADD CONSTRAINT ck_escrow_remaining_uint256 CHECK (f_is_uint256(remaining_amount, false)),
  ADD CONSTRAINT ck_escrow_chain_id_uint256 CHECK (f_is_uint256(chain_escrow_id, false)),
  ADD CONSTRAINT ck_escrow_token_uint256 CHECK (f_is_uint256(chain_token_id, false)),
  ADD CONSTRAINT ck_escrow_remaining_le_total CHECK (
    NOT (f_is_uint256(total_amount, true) AND f_is_uint256(remaining_amount, false))
    OR remaining_amount::numeric <= total_amount::numeric);`);
    await queryRunner.query(`-- T15 · an escrow is the Vault's copy of one purchase
CREATE FUNCTION f_escrow_terms() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p record; v_seller record; v_buyer record; v_type text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.purchase_id, NEW.chain_escrow_id, NEW.contract_address, NEW.chain_token_id,
        NEW.seller_wallet_id, NEW.buyer_wallet_id, NEW.total_amount, NEW.coupons_locked)
       IS DISTINCT FROM
       (OLD.purchase_id, OLD.chain_escrow_id, OLD.contract_address, OLD.chain_token_id,
        OLD.seller_wallet_id, OLD.buyer_wallet_id, OLD.total_amount, OLD.coupons_locked) THEN
      RAISE EXCEPTION 'escrow %: what was locked cannot change', OLD.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_escrow_terms';
    END IF;
    RETURN NEW;
  END IF;
  SELECT pu.total_price, pu.quantity, pu.seller_kind, pu.seller_id, pu.buyer_kind, pu.buyer_id,
         ch.chain_type_id
    INTO p
    FROM purchase pu
    JOIN listing l ON l.id = pu.listing_id
    LEFT JOIN coupon_type_chain ch ON ch.coupon_type_id = l.coupon_type_id
   WHERE pu.id = NEW.purchase_id;
  SELECT owner_kind, owner_id INTO v_seller FROM wallet WHERE id = NEW.seller_wallet_id;
  SELECT owner_kind, owner_id INTO v_buyer FROM wallet WHERE id = NEW.buyer_wallet_id;
  IF NEW.total_amount IS DISTINCT FROM p.total_price
     OR NEW.coupons_locked IS DISTINCT FROM p.quantity
     OR (v_seller.owner_kind, v_seller.owner_id) IS DISTINCT FROM (p.seller_kind, p.seller_id)
     OR (v_buyer.owner_kind, v_buyer.owner_id) IS DISTINCT FROM (p.buyer_kind, p.buyer_id)
     OR NEW.chain_token_id IS DISTINCT FROM p.chain_type_id THEN
    RAISE EXCEPTION 'escrow % does not match purchase % (amount, coupons, wallets or type)',
      NEW.id, NEW.purchase_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_escrow_terms';
  END IF;
  RETURN NEW;
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_escrow_terms
  BEFORE INSERT OR UPDATE ON escrow
  FOR EACH ROW EXECUTE FUNCTION f_escrow_terms();`);
    await queryRunner.query(`-- T16 · money leaves an escrow; it never comes back into it
CREATE FUNCTION f_escrow_progress() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT (f_is_uint256(NEW.remaining_amount, false)
          AND f_is_uint256(OLD.remaining_amount, false)) THEN
    RETURN NEW;  -- the CHECKs refuse malformed amounts
  END IF;
  IF NEW.remaining_amount::numeric > OLD.remaining_amount::numeric
     OR NEW.coupons_redeemed < OLD.coupons_redeemed
     OR (NOT OLD.active AND NEW.active) THEN
    RAISE EXCEPTION 'escrow %: remaining only falls, redeemed only grows, closed stays closed',
      OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_escrow_progress';
  END IF;
  RETURN NEW;
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_escrow_progress
  BEFORE UPDATE OF remaining_amount, coupons_redeemed, active ON escrow
  FOR EACH ROW EXECUTE FUNCTION f_escrow_progress();`);
    await queryRunner.query(`-- T17 · the Vault mirror and the ledger agree, at commit
CREATE FUNCTION f_escrow_matches_ledger() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_purchase text; v_balance numeric; v_remaining text;
BEGIN
  IF TG_TABLE_NAME = 'escrow' THEN
    v_purchase := NEW.purchase_id;
  ELSE
    IF coalesce(NEW.account, OLD.account) <> 'ESCROW' THEN
      RETURN NULL;
    END IF;
    v_purchase := substr(coalesce(NEW.account_id, OLD.account_id), length('ESCROW:') + 1);
  END IF;
  SELECT coalesce((SELECT amount::numeric FROM thb_balance
                    WHERE account = 'ESCROW' AND account_id = 'ESCROW:' || v_purchase), 0)
    INTO v_balance;
  SELECT remaining_amount INTO v_remaining FROM escrow WHERE purchase_id = v_purchase;
  IF NOT FOUND THEN
    IF v_balance <> 0 THEN
      RAISE EXCEPTION 'ESCROW:% holds % THB but no Vault escrow is recorded', v_purchase, v_balance
        USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_escrow_matches_ledger',
              HINT = 'write the escrow from FundsLocked in the same transaction';
    END IF;
  ELSIF v_remaining::numeric <> v_balance THEN
    RAISE EXCEPTION 'escrow of purchase % has % remaining, its ledger account holds %',
      v_purchase, v_remaining, v_balance
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_escrow_matches_ledger';
  END IF;
  RETURN NULL;
END $$;`);
    await queryRunner.query(`CREATE CONSTRAINT TRIGGER trg_escrow_matches_ledger
  AFTER INSERT OR UPDATE ON escrow
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION f_escrow_matches_ledger();`);
    await queryRunner.query(`CREATE CONSTRAINT TRIGGER trg_escrow_matches_ledger
  AFTER INSERT OR UPDATE OR DELETE ON thb_balance
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION f_escrow_matches_ledger();`);
    await queryRunner.query(`-- T13 · only the holder redeems, only a live code, never one that is for sale
CREATE FUNCTION f_redeem_admissible() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  c record;
  v_kind text := split_part(NEW.actor_scope, ':', 1);
  v_id   text := substr(NEW.actor_scope, length(split_part(NEW.actor_scope, ':', 1)) + 2);
  v_listing text;
BEGIN
  IF NEW.kind <> 'COUPON_REDEEM'
     OR NEW.actor_scope !~ '^(merchant|customer|admin|anon|system):.+$' THEN
    RETURN NEW;
  END IF;
  IF NEW.subject_id IS NULL THEN
    RAISE EXCEPTION 'COUPON_REDEEM needs the coupon code id in subject_id'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_redeem_admissible';
  END IF;
  SELECT cc.state, cc.holder_kind, cc.holder_id, t.starts_at, t.expires_at INTO c
    FROM coupon_code cc JOIN coupon_type t ON t.id = cc.coupon_type_id
   WHERE cc.id = NEW.subject_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'coupon code % not found', NEW.subject_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_redeem_admissible';
  END IF;
  IF c.state <> 'HELD' OR upper(v_kind) IS DISTINCT FROM c.holder_kind
     OR v_id IS DISTINCT FROM c.holder_id THEN
    RAISE EXCEPTION 'coupon code % is not held by %', NEW.subject_id, NEW.actor_scope
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_redeem_admissible';
  END IF;
  IF now() < c.starts_at OR now() >= c.expires_at THEN
    RAISE EXCEPTION 'coupon code % is outside its validity (% to %)',
      NEW.subject_id, c.starts_at, c.expires_at
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_redeem_admissible';
  END IF;
  SELECT i.listing_id INTO v_listing
    FROM listing_item i JOIN listing l ON l.id = i.listing_id
   WHERE i.coupon_code_id = NEW.subject_id AND l.status IN ('PENDING', 'ACTIVE')
   LIMIT 1;
  IF v_listing IS NOT NULL THEN
    RAISE EXCEPTION 'coupon code % is for sale in listing %: delist it first',
      NEW.subject_id, v_listing
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_redeem_admissible';
  END IF;
  RETURN NEW;
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_redeem_admissible
  BEFORE INSERT OR UPDATE OF kind, subject_id, actor_scope ON operation
  FOR EACH ROW EXECUTE FUNCTION f_redeem_admissible();`);
    await queryRunner.query(`-- T14 · a code is redeemed once, from HELD
CREATE FUNCTION f_coupon_redeemed_final() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state = 'REDEEMED' THEN
    IF (NEW.state, NEW.holder_kind, NEW.holder_id, NEW.redeemed_at, NEW.coupon_type_id)
       IS DISTINCT FROM
       (OLD.state, OLD.holder_kind, OLD.holder_id, OLD.redeemed_at, OLD.coupon_type_id) THEN
      RAISE EXCEPTION 'coupon code % is redeemed: nothing about it changes', OLD.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_coupon_redeemed_final';
    END IF;
  ELSIF NEW.state = 'REDEEMED' AND NEW.redeemed_at IS NOT NULL AND OLD.state <> 'HELD' THEN
    RAISE EXCEPTION 'coupon code % is %, only a HELD code can be redeemed', OLD.id, OLD.state
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_coupon_redeemed_final';
  END IF;
  RETURN NEW;
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_coupon_redeemed_final
  BEFORE UPDATE ON coupon_code
  FOR EACH ROW EXECUTE FUNCTION f_coupon_redeemed_final();`);
    await queryRunner.query(`-- T11 · no coupon is redeemed while its seller goes unpaid, at commit.
-- The Vault releases a redeemer's escrows of a type in its own order, not per code, so the rule
-- counts per (buyer, coupon type): redeemed codes the buyer bought ≤ coupons released to sellers.
CREATE FUNCTION f_redeemed_coupon_paid() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_redeemed bigint; v_paid bigint;
BEGIN
  IF NEW.state <> 'REDEEMED' OR NEW.holder_kind IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT count(DISTINCT cc.id) INTO v_redeemed
    FROM coupon_code cc
    JOIN listing_item i ON i.coupon_code_id = cc.id
    JOIN purchase p ON p.listing_id = i.listing_id AND p.status = 'SETTLED'
   WHERE cc.state = 'REDEEMED' AND cc.coupon_type_id = NEW.coupon_type_id
     AND cc.holder_kind = NEW.holder_kind AND cc.holder_id = NEW.holder_id
     AND p.buyer_kind = NEW.holder_kind AND p.buyer_id = NEW.holder_id;
  SELECT coalesce(sum(e.coupons_redeemed), 0) INTO v_paid
    FROM escrow e
    JOIN purchase p ON p.id = e.purchase_id
    JOIN listing l ON l.id = p.listing_id
   WHERE l.coupon_type_id = NEW.coupon_type_id
     AND p.buyer_kind = NEW.holder_kind AND p.buyer_id = NEW.holder_id;
  IF v_redeemed > v_paid THEN
    RAISE EXCEPTION '% %: % bought coupons of type % redeemed, only % paid out from escrow',
      NEW.holder_kind, NEW.holder_id, v_redeemed, NEW.coupon_type_id, v_paid
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_redeemed_coupon_paid',
            HINT = 'apply CouponRedeemed and FundsReleased of the same transaction together';
  END IF;
  RETURN NULL;
END $$;`);
    await queryRunner.query(`CREATE CONSTRAINT TRIGGER trg_redeemed_coupon_paid
  AFTER UPDATE OF state ON coupon_code
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION f_redeemed_coupon_paid();`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP TRIGGER trg_redeemed_coupon_paid ON coupon_code;`,
    );
    await queryRunner.query(`DROP FUNCTION f_redeemed_coupon_paid();`);
    await queryRunner.query(
      `DROP TRIGGER trg_coupon_redeemed_final ON coupon_code;`,
    );
    await queryRunner.query(`DROP FUNCTION f_coupon_redeemed_final();`);
    await queryRunner.query(`DROP TRIGGER trg_redeem_admissible ON operation;`);
    await queryRunner.query(`DROP FUNCTION f_redeem_admissible();`);
    await queryRunner.query(
      `DROP TRIGGER trg_escrow_matches_ledger ON thb_balance;`,
    );
    await queryRunner.query(
      `DROP TRIGGER trg_escrow_matches_ledger ON escrow;`,
    );
    await queryRunner.query(`DROP FUNCTION f_escrow_matches_ledger();`);
    await queryRunner.query(`DROP TRIGGER trg_escrow_progress ON escrow;`);
    await queryRunner.query(`DROP FUNCTION f_escrow_progress();`);
    await queryRunner.query(`DROP TRIGGER trg_escrow_terms ON escrow;`);
    await queryRunner.query(`DROP FUNCTION f_escrow_terms();`);
    await queryRunner.query(`ALTER TABLE escrow
  DROP CONSTRAINT ck_escrow_remaining_le_total,
  DROP CONSTRAINT ck_escrow_token_uint256,
  DROP CONSTRAINT ck_escrow_chain_id_uint256,
  DROP CONSTRAINT ck_escrow_remaining_uint256,
  DROP CONSTRAINT ck_escrow_total_uint256;`);
    await queryRunner.query(
      `ALTER TABLE escrow DROP CONSTRAINT ck_escrow_closed;`,
    );
    await queryRunner.query(
      `ALTER TABLE escrow DROP CONSTRAINT uq_escrow_purchase;`,
    );
    await queryRunner.query(
      `ALTER TABLE escrow DROP CONSTRAINT uq_escrow_chain;`,
    );
    await queryRunner.query(
      `ALTER TABLE escrow DROP CONSTRAINT fk_escrow_purchase;`,
    );
    await queryRunner.query(`ALTER TABLE escrow DROP COLUMN purchase_id;`);
    await queryRunner.query(`ALTER TABLE escrow DROP COLUMN chain_escrow_id;`);
  }
}
