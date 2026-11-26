import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Ported 1:1 from legacy-python/migrations/versions/0017_feat14_indexer.py
 * (SQL captured via `alembic upgrade/downgrade --sql`, PostgreSQL dialect).
 */
export class Feat14Indexer1732600000017 implements MigrationInterface {
  name = 'Feat14Indexer1732600000017';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE UNIQUE INDEX uq_block_live ON raw_block (block_number) WHERE orphaned_at IS NULL;`,
    );
    await queryRunner.query(
      `CREATE INDEX ix_block_number ON raw_block (block_number);`,
    );
    await queryRunner.query(
      `CREATE INDEX ix_event_unapplied ON chain_event (block_number, log_index) WHERE applied_at IS NULL AND orphaned_at IS NULL;`,
    );
    await queryRunner.query(
      `CREATE INDEX ix_event_by_block ON chain_event (block_number);`,
    );
    await queryRunner.query(`DELETE FROM coupon_holding;`);
    await queryRunner.query(
      `ALTER TABLE coupon_holding DROP COLUMN updated_at;`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_holding DROP COLUMN applied_at;`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_holding DROP COLUMN coupon_code_id;`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_holding ALTER COLUMN chain_event_id SET NOT NULL;`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_holding ALTER COLUMN as_of_block SET NOT NULL;`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_holding ALTER COLUMN as_of_time SET NOT NULL;`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_holding DROP CONSTRAINT ck_coupon_holding_holder_kind_enum;`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_holding ADD CONSTRAINT ck_coupon_holding_holder_kind_enum CHECK (holder_kind IN ('MERCHANT', 'CUSTOMER', 'PLATFORM', 'EXTERNAL'));`,
    );
    await queryRunner.query(
      `ALTER TABLE point_balance DROP CONSTRAINT ck_point_balance_holder_kind_enum;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_balance ADD CONSTRAINT ck_point_balance_holder_kind_enum CHECK (holder_kind IN ('MERCHANT', 'CUSTOMER', 'PLATFORM', 'EXTERNAL'));`,
    );
    await queryRunner.query(`CREATE TABLE coupon_redemption (
    coupon_code_id TEXT NOT NULL, 
    redeemer_kind VARCHAR(40) NOT NULL, 
    redeemer_id TEXT NOT NULL, 
    chain_event_id TEXT NOT NULL, 
    as_of_block BIGINT NOT NULL, 
    as_of_time TIMESTAMP WITH TIME ZONE NOT NULL, 
    PRIMARY KEY (coupon_code_id), 
    CONSTRAINT ck_coupon_redemption_redeemer_kind_enum CHECK (redeemer_kind IN ('MERCHANT', 'CUSTOMER', 'PLATFORM', 'EXTERNAL')), 
    FOREIGN KEY(coupon_code_id) REFERENCES coupon_code (id), 
    FOREIGN KEY(chain_event_id) REFERENCES chain_event (id)
);`);
    await queryRunner.query(`-- an address is stored in one spelling, so the projector finds a wallet through uq on address
ALTER TABLE wallet ADD CONSTRAINT ck_wallet_address_lower CHECK (address = lower(address));`);
    await queryRunner.query(`ALTER TABLE coupon_holding ADD CONSTRAINT ck_coupon_holding_quantity_uint256
  CHECK (f_is_uint256(quantity, true));`);
    await queryRunner.query(`ALTER TABLE point_balance ADD CONSTRAINT ck_point_balance_amount_uint256
  CHECK (f_is_uint256(amount, true));`);
    await queryRunner.query(`-- T32 · N by the time asked, so changing it does not rewrite the past
CREATE FUNCTION f_finality_depth(p_at timestamptz) RETURNS integer LANGUAGE sql STABLE AS $$
  SELECT depth_blocks FROM finality_config
   WHERE effective_from <= p_at ORDER BY effective_from DESC LIMIT 1
$$;`);
    await queryRunner.query(`CREATE FUNCTION f_indexer_owner() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.indexer_owner', true), '')
$$;`);
    await queryRunner.query(`-- T2-T6 · L8: one process holds the lease and only it moves the cursor
CREATE FUNCTION f_indexer_cursor_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_me text := f_indexer_owner();
BEGIN
  IF NEW.lease_owner IS DISTINCT FROM OLD.lease_owner
     OR NEW.lease_until IS DISTINCT FROM OLD.lease_until THEN
    IF NEW.lease_owner IS DISTINCT FROM OLD.lease_owner AND NEW.last_block <> OLD.last_block THEN
      RAISE EXCEPTION 'the lease changes hands and the cursor moves in one statement'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_cursor_needs_lease',
              HINT = 'take the lease, then move the cursor in the next statement';
    END IF;
    IF OLD.lease_owner IS NOT NULL AND OLD.lease_until > now()
       AND OLD.lease_owner IS DISTINCT FROM v_me THEN
      RAISE EXCEPTION 'the lease is held by % until %', OLD.lease_owner, OLD.lease_until
        USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_cursor_lease';
    END IF;
    IF NEW.lease_owner IS NOT NULL AND NEW.lease_owner IS DISTINCT FROM v_me THEN
      RAISE EXCEPTION 'a lease is taken by the process itself (app.indexer_owner is %)',
        coalesce(v_me, 'not set')
        USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_cursor_lease';
    END IF;
  END IF;

  IF NEW.last_block = OLD.last_block
     AND NEW.last_block_hash IS NOT DISTINCT FROM OLD.last_block_hash THEN
    RETURN NEW;
  END IF;
  IF NEW.lease_owner IS NULL OR NEW.lease_until <= now() THEN
    RAISE EXCEPTION 'the cursor moves only under a live lease'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_cursor_needs_lease';
  END IF;
  IF NEW.lease_owner IS DISTINCT FROM v_me THEN
    RAISE EXCEPTION 'the lease is %''s, not this process''s (%)', NEW.lease_owner,
      coalesce(v_me, 'app.indexer_owner not set')
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_cursor_needs_lease';
  END IF;
  IF NEW.last_block < OLD.last_block
     OR (NEW.last_block = OLD.last_block
         AND NEW.last_block_hash IS DISTINCT FROM OLD.last_block_hash) THEN
    IF NOT EXISTS (
      SELECT 1 FROM reorg_log
       WHERE outcome = 'ROLLED_BACK' AND detected_at = now()
         AND fork_block = NEW.last_block + 1 AND old_tip = OLD.last_block) THEN
      RAISE EXCEPTION 'the cursor steps back from % to % only by a reorg rolled back now',
        OLD.last_block, NEW.last_block
        USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_cursor_rewind';
    END IF;
  END IF;
  RETURN NEW;
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_indexer_cursor_guard
  BEFORE UPDATE ON indexer_cursor
  FOR EACH ROW EXECUTE FUNCTION f_indexer_cursor_guard();`);
    await queryRunner.query(`-- T7 T8 · RFD 5: the live chain is linked by hash, in both directions
CREATE FUNCTION f_block_links_to_parent() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_below text; v_above_parent text;
BEGIN
  IF NEW.orphaned_at IS NOT NULL OR NEW.parent_hash = NEW.block_hash THEN
    RETURN NEW;  -- an orphaned block links to nothing; its own parent is ck_not_own_parent's
  END IF;
  SELECT block_hash INTO v_below FROM raw_block
   WHERE block_number = NEW.block_number - 1 AND orphaned_at IS NULL;
  IF FOUND AND NEW.parent_hash <> v_below THEN
    RAISE EXCEPTION 'block % names parent % but the live block % is %', NEW.block_number,
      NEW.parent_hash, NEW.block_number - 1, v_below
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_block_links_to_parent',
            HINT = 'a reorg: orphan the old blocks first';
  END IF;
  SELECT parent_hash INTO v_above_parent FROM raw_block
   WHERE block_number = NEW.block_number + 1 AND orphaned_at IS NULL;
  IF FOUND AND v_above_parent <> NEW.block_hash THEN
    RAISE EXCEPTION 'the live block % does not descend from block %', NEW.block_number + 1,
      NEW.block_hash
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_block_links_to_parent';
  END IF;
  RETURN NEW;
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_block_links_to_parent
  BEFORE INSERT ON raw_block
  FOR EACH ROW EXECUTE FUNCTION f_block_links_to_parent();`);
    await queryRunner.query(`-- T10b · a block is what the chain said; it is orphaned once and never comes back
CREATE FUNCTION f_raw_block_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE'
     OR NEW.block_hash <> OLD.block_hash OR NEW.block_number <> OLD.block_number
     OR NEW.parent_hash <> OLD.parent_hash OR NEW."timestamp" <> OLD."timestamp"
     OR NEW.tx_count <> OLD.tx_count OR NEW.read_at <> OLD.read_at
     OR (OLD.orphaned_at IS NOT NULL AND NEW.orphaned_at IS DISTINCT FROM OLD.orphaned_at) THEN
    RAISE EXCEPTION 'raw_block %: only orphaned_at is set, once', OLD.block_hash
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_raw_block_guard';
  END IF;
  RETURN NEW;
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_raw_block_guard
  BEFORE UPDATE OR DELETE ON raw_block
  FOR EACH ROW EXECUTE FUNCTION f_raw_block_guard();`);
    await queryRunner.query(`-- T15b T15c · an event is read from a live block and carries that block's number and time
CREATE FUNCTION f_event_matches_block() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE b raw_block;
BEGIN
  SELECT * INTO b FROM raw_block WHERE block_hash = NEW.block_hash;
  IF NOT FOUND THEN
    RETURN NEW;  -- the foreign key's
  END IF;
  IF NEW.block_number <> b.block_number OR NEW.block_timestamp <> b."timestamp" THEN
    RAISE EXCEPTION 'event %: block % at % but its block is % at %', NEW.id, NEW.block_number,
      NEW.block_timestamp, b.block_number, b."timestamp"
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_event_matches_block';
  END IF;
  IF b.orphaned_at IS NOT NULL OR NEW.orphaned_at IS NOT NULL OR NEW.applied_at IS NOT NULL
     OR NEW.finalized_at IS NOT NULL THEN
    RAISE EXCEPTION 'event % is read from a live block, unapplied and not final', NEW.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_event_matches_block';
  END IF;
  RETURN NEW;
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_event_matches_block
  BEFORE INSERT ON chain_event
  FOR EACH ROW EXECUTE FUNCTION f_event_matches_block();`);
    await queryRunner.query(`-- T15d T27 T27b · what the chain said stays; orphaned, finalized are set once; final is final
CREATE FUNCTION f_chain_event_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_tip bigint;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'chain_event %: events are not deleted; a reorg orphans them', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_chain_event_guard';
  END IF;
  IF NEW.orphaned_at IS NOT NULL AND OLD.finalized_at IS NOT NULL THEN
    RAISE EXCEPTION 'event % is final since % and cannot be orphaned', OLD.id, OLD.finalized_at
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_final_not_orphanable',
            HINT = 'a reorg deeper than N goes to MANUAL_REVIEW';
  END IF;
  IF NEW.id <> OLD.id OR NEW.block_number <> OLD.block_number OR NEW.block_hash <> OLD.block_hash
     OR NEW.tx_hash <> OLD.tx_hash OR NEW.log_index <> OLD.log_index
     OR NEW.address <> OLD.address OR NEW.topic0 <> OLD.topic0
     OR NEW.topics::text <> OLD.topics::text OR NEW.data <> OLD.data
     OR NEW.block_timestamp <> OLD.block_timestamp
     OR (OLD.operation_id IS NOT NULL AND NEW.operation_id IS DISTINCT FROM OLD.operation_id)
     OR (OLD.orphaned_at IS NOT NULL AND NEW.orphaned_at IS DISTINCT FROM OLD.orphaned_at)
     OR ((NEW.event_name <> OLD.event_name OR NEW.args::text IS DISTINCT FROM OLD.args::text)
         AND (OLD.applied_at IS NOT NULL OR NEW.applied_at IS NOT NULL)) THEN
    RAISE EXCEPTION 'chain_event %: what the chain said is kept; args change only unapplied',
      OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_chain_event_guard';
  END IF;
  IF NEW.finalized_at IS DISTINCT FROM OLD.finalized_at THEN
    IF OLD.finalized_at IS NOT NULL THEN
      RAISE EXCEPTION 'event % is final since %', OLD.id, OLD.finalized_at
        USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_event_finality';
    END IF;
    SELECT last_block INTO v_tip FROM indexer_cursor WHERE id = 'main';
    IF NEW.orphaned_at IS NOT NULL OR NEW.applied_at IS NULL
       OR NEW.block_number > coalesce(v_tip, 0) - f_finality_depth(now()) THEN
      RAISE EXCEPTION 'event % at block % is not % blocks below the cursor %', NEW.id,
        NEW.block_number, f_finality_depth(now()), v_tip
        USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_event_finality';
    END IF;
  END IF;
  RETURN NEW;
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_chain_event_guard
  BEFORE UPDATE OR DELETE ON chain_event
  FOR EACH ROW EXECUTE FUNCTION f_chain_event_guard();`);
    await queryRunner.query(`-- T11 T36 · L8 at commit: the cursor covers every live block and event, names a live block,
-- and a live event sits on a live block (each row checks its own side; one trigger name
-- per table so a test can fire one side: SET CONSTRAINTS trg_event_consistent IMMEDIATE)
CREATE FUNCTION f_indexer_consistent() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c indexer_cursor; v_n bigint; v_number bigint; v_hash text; v_orphaned timestamptz;
BEGIN
  SELECT * INTO c FROM indexer_cursor WHERE id = 'main';
  IF TG_TABLE_NAME = 'indexer_cursor' THEN
    IF NOT FOUND THEN
      RETURN NULL;
    END IF;
    IF c.last_block > 0 AND NOT EXISTS (
      SELECT 1 FROM raw_block
       WHERE block_number = c.last_block AND block_hash = c.last_block_hash
         AND orphaned_at IS NULL) THEN
      RAISE EXCEPTION 'the cursor names block % %, which is not a live block', c.last_block,
        c.last_block_hash
        USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_cursor_on_live_block';
    END IF;
    SELECT max(block_number) INTO v_n FROM chain_event
     WHERE orphaned_at IS NULL AND block_number > c.last_block;
    IF v_n IS NOT NULL THEN
      RAISE EXCEPTION 'a live event at block % is above the cursor %', v_n, c.last_block
        USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_event_within_cursor';
    END IF;
    SELECT max(block_number) INTO v_n FROM raw_block
     WHERE orphaned_at IS NULL AND block_number > c.last_block;
    IF v_n IS NOT NULL THEN
      RAISE EXCEPTION 'a live block % is above the cursor %', v_n, c.last_block
        USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_block_within_cursor';
    END IF;
    RETURN NULL;
  END IF;

  -- the row as it is now, not as it was when the event was queued
  IF TG_TABLE_NAME = 'chain_event' THEN
    SELECT block_number, block_hash, orphaned_at INTO v_number, v_hash, v_orphaned
      FROM chain_event WHERE id = NEW.id;
  ELSE
    SELECT block_number, block_hash, orphaned_at INTO v_number, v_hash, v_orphaned
      FROM raw_block WHERE block_hash = NEW.block_hash;
  END IF;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF v_orphaned IS NULL AND (c.id IS NULL OR v_number > c.last_block) THEN
    RAISE EXCEPTION '% at block % is above the cursor %', TG_TABLE_NAME, v_number,
      coalesce(c.last_block::text, '(no indexer_cursor row)')
      USING ERRCODE = 'check_violation',
            CONSTRAINT = CASE TG_TABLE_NAME WHEN 'chain_event' THEN 'trg_event_within_cursor'
                                            ELSE 'trg_block_within_cursor' END,
            HINT = 'L8: move the cursor in the transaction that writes what it covers';
  END IF;
  IF TG_TABLE_NAME = 'chain_event' THEN
    IF EXISTS (SELECT 1 FROM raw_block b WHERE b.block_hash = v_hash
                AND (b.orphaned_at IS NULL) <> (v_orphaned IS NULL)) THEN
      RAISE EXCEPTION 'event %: live or orphaned with its block', NEW.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_orphan_consistent';
    END IF;
  ELSIF EXISTS (SELECT 1 FROM chain_event e WHERE e.block_hash = v_hash
                 AND (e.orphaned_at IS NULL) <> (v_orphaned IS NULL)) THEN
    RAISE EXCEPTION 'block %: its events are live or orphaned with it', v_hash
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_orphan_consistent';
  END IF;
  RETURN NULL;
END $$;`);
    await queryRunner.query(`CREATE CONSTRAINT TRIGGER trg_event_consistent
  AFTER INSERT OR UPDATE ON chain_event
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION f_indexer_consistent();`);
    await queryRunner.query(`CREATE CONSTRAINT TRIGGER trg_block_consistent
  AFTER INSERT OR UPDATE ON raw_block
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION f_indexer_consistent();`);
    await queryRunner.query(`CREATE CONSTRAINT TRIGGER trg_cursor_consistent
  AFTER INSERT OR UPDATE ON indexer_cursor
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION f_indexer_consistent();`);
    await queryRunner.query(`-- T29-T31b · a reorg record states what the database sees, and is kept as written
CREATE FUNCTION f_reorg_log_facts() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_tip bigint; v_n integer; v_events integer; v_final integer;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'reorg_log %: a record of what happened is not edited', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_reorg_log_append_only';
  END IF;
  IF NEW.depth IS DISTINCT FROM NEW.old_tip - NEW.fork_block + 1 OR NEW.fork_block < 1 THEN
    RETURN NEW;  -- ck_depth_matches / ck_reorg_fork_block_pos
  END IF;
  NEW.detected_at := now();
  SELECT last_block INTO v_tip FROM indexer_cursor WHERE id = 'main';
  v_n := f_finality_depth(now());
  SELECT count(*), count(*) FILTER (WHERE finalized_at IS NOT NULL) INTO v_events, v_final
    FROM chain_event WHERE block_number >= NEW.fork_block AND orphaned_at IS NULL;
  IF NEW.old_tip IS DISTINCT FROM v_tip OR NEW.finality_depth IS DISTINCT FROM v_n
     OR NEW.orphaned_events <> v_events THEN
    RAISE EXCEPTION 'reorg %: tip %, N %, % live events from block %, not % / % / %', NEW.id,
      v_tip, v_n, v_events, NEW.fork_block, NEW.old_tip, NEW.finality_depth, NEW.orphaned_events
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_reorg_log_facts';
  END IF;
  IF NEW.outcome IS DISTINCT FROM
     (CASE WHEN NEW.depth > v_n OR v_final > 0 THEN 'MANUAL_REVIEW' ELSE 'ROLLED_BACK' END) THEN
    RAISE EXCEPTION 'reorg % of depth % (N %, % final events) cannot be %', NEW.id, NEW.depth,
      v_n, v_final, NEW.outcome
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_reorg_outcome_matches_depth';
  END IF;
  RETURN NEW;
END $$;`);
    await queryRunner.query(`CREATE TRIGGER trg_reorg_log_facts
  BEFORE INSERT OR UPDATE OR DELETE ON reorg_log
  FOR EACH ROW EXECUTE FUNCTION f_reorg_log_facts();`);
    await queryRunner.query(`-- the projector ----------------------------------------------------------------------------

CREATE FUNCTION f_holder_of(p_address text, OUT kind text, OUT id text)
LANGUAGE sql STABLE AS $$
  SELECT coalesce(w.owner_kind, 'EXTERNAL'), coalesce(w.owner_id, lower(p_address))
    FROM (SELECT 1) one LEFT JOIN wallet w ON w.address = lower(p_address)
$$;`);
    await queryRunner.query(`CREATE FUNCTION f_is_zero_address(p_address text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT lower(p_address) = '0x' || repeat('0', 40)
$$;`);
    await queryRunner.query(`CREATE FUNCTION f_apply_fail(p_event text, p_name text, p_what text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'event %: %', p_event, p_what
    USING ERRCODE = 'check_violation', CONSTRAINT = p_name;
END $$;`);
    await queryRunner.query(`-- one holder's amount in a projection moves by v (negative: out); zero rows are removed
CREATE FUNCTION f_project_coupon(e chain_event, p_type text, p_address text, p_delta numeric)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE h record; v_have numeric;
BEGIN
  IF f_is_zero_address(p_address) THEN
    RETURN;
  END IF;
  h := f_holder_of(p_address);
  SELECT quantity::numeric INTO v_have FROM coupon_holding
   WHERE coupon_type_id = p_type AND holder_kind = h.kind AND holder_id = h.id FOR UPDATE;
  IF coalesce(v_have, 0) + p_delta < 0 THEN
    PERFORM f_apply_fail(e.id, 'apply_insufficient_balance',
      format('%s holds %s of %s, sends %s', p_address, coalesce(v_have, 0), p_type, -p_delta));
  ELSIF coalesce(v_have, 0) + p_delta = 0 THEN
    DELETE FROM coupon_holding
     WHERE coupon_type_id = p_type AND holder_kind = h.kind AND holder_id = h.id;
  ELSIF v_have IS NULL THEN
    INSERT INTO coupon_holding (id, coupon_type_id, holder_kind, holder_id, quantity,
                                chain_event_id, as_of_block, as_of_time)
    VALUES (p_type || ':' || h.kind || ':' || h.id, p_type, h.kind, h.id, p_delta::text,
            e.id, e.block_number, e.block_timestamp);
  ELSE
    UPDATE coupon_holding
       SET quantity = (v_have + p_delta)::text, chain_event_id = e.id,
           as_of_block = e.block_number, as_of_time = e.block_timestamp
     WHERE coupon_type_id = p_type AND holder_kind = h.kind AND holder_id = h.id;
  END IF;
END $$;`);
    await queryRunner.query(`CREATE FUNCTION f_project_point(e chain_event, p_type text, p_address text, p_delta numeric)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE h record; v_have numeric;
BEGIN
  IF f_is_zero_address(p_address) THEN
    RETURN;
  END IF;
  h := f_holder_of(p_address);
  SELECT amount::numeric INTO v_have FROM point_balance
   WHERE point_type_id = p_type AND holder_kind = h.kind AND holder_id = h.id FOR UPDATE;
  IF coalesce(v_have, 0) + p_delta < 0 THEN
    PERFORM f_apply_fail(e.id, 'apply_insufficient_balance',
      format('%s holds %s of %s, sends %s', p_address, coalesce(v_have, 0), p_type, -p_delta));
  ELSIF coalesce(v_have, 0) + p_delta = 0 THEN
    DELETE FROM point_balance
     WHERE point_type_id = p_type AND holder_kind = h.kind AND holder_id = h.id;
  ELSIF v_have IS NULL THEN
    INSERT INTO point_balance (point_type_id, holder_kind, holder_id, amount, as_of_block)
    VALUES (p_type, h.kind, h.id, p_delta::text, e.block_number);
  ELSE
    UPDATE point_balance SET amount = (v_have + p_delta)::text, as_of_block = e.block_number
     WHERE point_type_id = p_type AND holder_kind = h.kind AND holder_id = h.id;
  END IF;
END $$;`);
    await queryRunner.query(`-- T16-T19 · the one function that turns an event into projection rows
CREATE FUNCTION f_apply_event(p_event_id text) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  e chain_event; v_args jsonb; v_type text; v_code text; v_ref text; i integer;
  v_ids jsonb; v_values jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('indexer'));
  SELECT * INTO e FROM chain_event WHERE id = p_event_id FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM f_apply_fail(p_event_id, 'apply_unknown_event', 'no such chain_event');
  END IF;
  IF e.orphaned_at IS NOT NULL OR e.applied_at IS NOT NULL THEN
    RETURN false;
  END IF;
  v_args := e.args::jsonb;

  CASE e.event_name
  WHEN 'CouponTransfer' THEN
    v_ids := v_args -> 'ids';
    v_values := v_args -> 'values';
    IF jsonb_typeof(v_ids) IS DISTINCT FROM 'array'
       OR jsonb_typeof(v_values) IS DISTINCT FROM 'array'
       OR jsonb_array_length(v_ids) <> jsonb_array_length(v_values)
       OR jsonb_array_length(v_ids) = 0 THEN
      PERFORM f_apply_fail(e.id, 'apply_bad_args', 'ids and values are two lists of one length');
    END IF;
    FOR i IN 0 .. jsonb_array_length(v_ids) - 1 LOOP
      IF NOT f_is_uint256(v_values ->> i, false) THEN
        PERFORM f_apply_fail(e.id, 'apply_bad_args', 'a value is not a uint256');
      END IF;
      SELECT coupon_type_id INTO v_type FROM coupon_type_chain
       WHERE lower(contract_address) = lower(e.address) AND chain_type_id = v_ids ->> i;
      IF NOT FOUND THEN
        PERFORM f_apply_fail(e.id, 'apply_unknown_coupon_type',
          format('no coupon type %s on %s', v_ids ->> i, e.address));
      END IF;
      PERFORM f_project_coupon(e, v_type, v_args ->> 'from', -(v_values ->> i)::numeric);
      PERFORM f_project_coupon(e, v_type, v_args ->> 'to', (v_values ->> i)::numeric);
    END LOOP;

  WHEN 'PointTransfer' THEN
    IF NOT f_is_uint256(v_args ->> 'value', false) THEN
      PERFORM f_apply_fail(e.id, 'apply_bad_args', 'value is not a uint256');
    END IF;
    SELECT point_type_id INTO v_type FROM point_type_chain
     WHERE lower(contract_address) = lower(e.address);
    IF NOT FOUND THEN
      PERFORM f_apply_fail(e.id, 'apply_unknown_point_type', 'no point type at ' || e.address);
    END IF;
    PERFORM f_project_point(e, v_type, v_args ->> 'from', -(v_args ->> 'value')::numeric);
    PERFORM f_project_point(e, v_type, v_args ->> 'to', (v_args ->> 'value')::numeric);

  WHEN 'CouponRedeemed' THEN
    SELECT coupon_type_id INTO v_type FROM coupon_type_chain
     WHERE lower(contract_address) = lower(e.address) AND chain_type_id = v_args ->> 'typeId';
    IF NOT FOUND THEN
      PERFORM f_apply_fail(e.id, 'apply_unknown_coupon_type',
        format('no coupon type %s on %s', v_args ->> 'typeId', e.address));
    END IF;
    IF jsonb_typeof(v_args -> 'redeemCodes') IS DISTINCT FROM 'array'
       OR (v_args ->> 'amount') IS DISTINCT FROM jsonb_array_length(v_args -> 'redeemCodes')::text
    THEN
      PERFORM f_apply_fail(e.id, 'apply_bad_args', 'amount is the number of redeemCodes');
    END IF;
    FOR v_ref IN SELECT jsonb_array_elements_text(v_args -> 'redeemCodes') LOOP
      SELECT id INTO v_code FROM coupon_code
       WHERE code_ref = lower(v_ref) AND coupon_type_id = v_type;
      IF NOT FOUND THEN
        PERFORM f_apply_fail(e.id, 'apply_unknown_code',
          format('%s is no code of %s', v_ref, v_type));
      END IF;
      INSERT INTO coupon_redemption (coupon_code_id, redeemer_kind, redeemer_id, chain_event_id,
                                     as_of_block, as_of_time)
      SELECT v_code, h.kind, h.id, e.id, e.block_number, e.block_timestamp
        FROM f_holder_of(v_args ->> 'owner') h;
    END LOOP;

  ELSE
    NULL;  -- UNKNOWN: kept, marked applied so it does not wait forever, projections untouched
  END CASE;

  UPDATE chain_event SET applied_at = now() WHERE id = e.id;
  RETURN true;
END $$;`);
    await queryRunner.query(`-- in chain order: (block_number, log_index)
CREATE FUNCTION f_apply_pending(p_limit integer DEFAULT 1000) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE r record; n integer := 0;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('indexer'));
  FOR r IN SELECT id FROM chain_event WHERE applied_at IS NULL AND orphaned_at IS NULL
            ORDER BY block_number, log_index LIMIT p_limit LOOP
    IF f_apply_event(r.id) THEN
      n := n + 1;
    END IF;
  END LOOP;
  RETURN n;
END $$;`);
    await queryRunner.query(`-- T20-T23 · RFD 6 §3.2: delete every projection, apply every live event again
CREATE FUNCTION f_replay_projections() RETURNS integer LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('indexer'));
  DELETE FROM coupon_redemption;
  DELETE FROM coupon_holding;
  DELETE FROM point_balance;
  UPDATE chain_event SET applied_at = NULL WHERE orphaned_at IS NULL AND applied_at IS NOT NULL;
  RETURN f_apply_pending(2147483647);
END $$;`);
    await queryRunner.query(`-- T24 T29 · orphan and replay, never undo event by event; deeper than N stops for a person
CREATE FUNCTION f_handle_reorg(p_fork_block bigint, p_owner text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE c indexer_cursor; v_id text; v_n integer; v_events integer; v_final integer;
        v_outcome text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('indexer'));
  SELECT * INTO c FROM indexer_cursor WHERE id = 'main' FOR UPDATE;
  IF NOT FOUND OR c.lease_owner IS DISTINCT FROM p_owner OR c.lease_until <= now()
     OR p_owner IS DISTINCT FROM f_indexer_owner() THEN
    RAISE EXCEPTION 'a reorg is handled by the process holding the lease (%), not %',
      c.lease_owner, p_owner
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_cursor_needs_lease';
  END IF;
  IF p_fork_block < 1 OR p_fork_block > c.last_block THEN
    RAISE EXCEPTION 'fork block % is not at or below the tip %', p_fork_block, c.last_block
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_reorg_log_facts';
  END IF;
  v_n := f_finality_depth(now());
  SELECT count(*), count(*) FILTER (WHERE finalized_at IS NOT NULL) INTO v_events, v_final
    FROM chain_event WHERE block_number >= p_fork_block AND orphaned_at IS NULL;
  v_outcome := CASE WHEN c.last_block - p_fork_block + 1 > v_n OR v_final > 0
                    THEN 'MANUAL_REVIEW' ELSE 'ROLLED_BACK' END;
  v_id := 'rg_' || p_fork_block || '_' || to_char(clock_timestamp(), 'YYYYMMDDHH24MISSUS');
  INSERT INTO reorg_log (id, fork_block, old_tip, depth, finality_depth, orphaned_events,
                         outcome, note)
  VALUES (v_id, p_fork_block, c.last_block, c.last_block - p_fork_block + 1, v_n, v_events,
          v_outcome,
          CASE WHEN v_final > 0 THEN v_final || ' final events in the orphaned range' END);
  IF v_outcome = 'MANUAL_REVIEW' THEN
    RETURN v_id;  -- nothing moves; a person decides
  END IF;

  UPDATE chain_event SET applied_at = NULL
   WHERE block_number >= p_fork_block AND orphaned_at IS NULL;
  UPDATE chain_event SET orphaned_at = now()
   WHERE block_number >= p_fork_block AND orphaned_at IS NULL;
  UPDATE raw_block SET orphaned_at = now()
   WHERE block_number >= p_fork_block AND orphaned_at IS NULL;
  UPDATE indexer_cursor
     SET last_block = p_fork_block - 1,
         last_block_hash = (SELECT block_hash FROM raw_block
                             WHERE block_number = p_fork_block - 1 AND orphaned_at IS NULL),
         updated_at = now()
   WHERE id = 'main';
  PERFORM f_replay_projections();
  RETURN v_id;
END $$;`);
    await queryRunner.query(`-- T28 · after the cursor moves: applied events at least N below it become final
CREATE FUNCTION f_mark_finalized() RETURNS integer LANGUAGE plpgsql AS $$
DECLARE v_tip bigint; v_rows integer;
BEGIN
  SELECT last_block INTO v_tip FROM indexer_cursor WHERE id = 'main';
  UPDATE chain_event SET finalized_at = now()
   WHERE finalized_at IS NULL AND orphaned_at IS NULL AND applied_at IS NOT NULL
     AND block_number <= v_tip - f_finality_depth(now());
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows;
END $$;`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP FUNCTION f_mark_finalized();`);
    await queryRunner.query(`DROP FUNCTION f_handle_reorg(bigint, text);`);
    await queryRunner.query(`DROP FUNCTION f_replay_projections();`);
    await queryRunner.query(`DROP FUNCTION f_apply_pending(integer);`);
    await queryRunner.query(`DROP FUNCTION f_apply_event(text);`);
    await queryRunner.query(
      `DROP FUNCTION f_project_point(chain_event, text, text, numeric);`,
    );
    await queryRunner.query(
      `DROP FUNCTION f_project_coupon(chain_event, text, text, numeric);`,
    );
    await queryRunner.query(`DROP FUNCTION f_apply_fail(text, text, text);`);
    await queryRunner.query(`DROP FUNCTION f_is_zero_address(text);`);
    await queryRunner.query(`DROP FUNCTION f_holder_of(text);`);
    await queryRunner.query(`DROP TRIGGER trg_reorg_log_facts ON reorg_log;`);
    await queryRunner.query(`DROP FUNCTION f_reorg_log_facts();`);
    await queryRunner.query(
      `DROP TRIGGER trg_cursor_consistent ON indexer_cursor;`,
    );
    await queryRunner.query(`DROP TRIGGER trg_block_consistent ON raw_block;`);
    await queryRunner.query(
      `DROP TRIGGER trg_event_consistent ON chain_event;`,
    );
    await queryRunner.query(`DROP FUNCTION f_indexer_consistent();`);
    await queryRunner.query(
      `DROP TRIGGER trg_chain_event_guard ON chain_event;`,
    );
    await queryRunner.query(`DROP FUNCTION f_chain_event_guard();`);
    await queryRunner.query(
      `DROP TRIGGER trg_event_matches_block ON chain_event;`,
    );
    await queryRunner.query(`DROP FUNCTION f_event_matches_block();`);
    await queryRunner.query(`DROP TRIGGER trg_raw_block_guard ON raw_block;`);
    await queryRunner.query(`DROP FUNCTION f_raw_block_guard();`);
    await queryRunner.query(
      `DROP TRIGGER trg_block_links_to_parent ON raw_block;`,
    );
    await queryRunner.query(`DROP FUNCTION f_block_links_to_parent();`);
    await queryRunner.query(
      `DROP TRIGGER trg_indexer_cursor_guard ON indexer_cursor;`,
    );
    await queryRunner.query(`DROP FUNCTION f_indexer_cursor_guard();`);
    await queryRunner.query(`DROP FUNCTION f_indexer_owner();`);
    await queryRunner.query(`DROP FUNCTION f_finality_depth(timestamptz);`);
    await queryRunner.query(
      `ALTER TABLE point_balance DROP CONSTRAINT ck_point_balance_amount_uint256;`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_holding DROP CONSTRAINT ck_coupon_holding_quantity_uint256;`,
    );
    await queryRunner.query(
      `ALTER TABLE wallet DROP CONSTRAINT ck_wallet_address_lower;`,
    );
    await queryRunner.query(`DROP TABLE coupon_redemption;`);
    await queryRunner.query(`DELETE FROM coupon_holding;`);
    await queryRunner.query(
      `DELETE FROM point_balance WHERE NOT (holder_kind IN ('MERCHANT', 'CUSTOMER'));`,
    );
    await queryRunner.query(
      `ALTER TABLE point_balance DROP CONSTRAINT ck_point_balance_holder_kind_enum;`,
    );
    await queryRunner.query(
      `ALTER TABLE point_balance ADD CONSTRAINT ck_point_balance_holder_kind_enum CHECK (holder_kind IN ('MERCHANT', 'CUSTOMER'));`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_holding DROP CONSTRAINT ck_coupon_holding_holder_kind_enum;`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_holding ADD CONSTRAINT ck_coupon_holding_holder_kind_enum CHECK (holder_kind IN ('MERCHANT', 'CUSTOMER'));`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_holding ALTER COLUMN as_of_time DROP NOT NULL;`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_holding ALTER COLUMN as_of_block DROP NOT NULL;`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_holding ALTER COLUMN chain_event_id DROP NOT NULL;`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_holding ADD COLUMN coupon_code_id TEXT;`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_holding ADD CONSTRAINT coupon_holding_coupon_code_id_fkey FOREIGN KEY(coupon_code_id) REFERENCES coupon_code (id);`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_holding ADD COLUMN applied_at TIMESTAMP WITH TIME ZONE DEFAULT now();`,
    );
    await queryRunner.query(
      `ALTER TABLE coupon_holding ADD COLUMN updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL;`,
    );
    await queryRunner.query(`DROP INDEX ix_event_by_block;`);
    await queryRunner.query(`DROP INDEX ix_event_unapplied;`);
    await queryRunner.query(`DROP INDEX ix_block_number;`);
    await queryRunner.query(`DROP INDEX uq_block_live;`);
  }
}
