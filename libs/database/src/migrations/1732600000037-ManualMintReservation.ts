import { MigrationInterface, QueryRunner } from 'typeorm';

export class ManualMintReservation1732600000037 implements MigrationInterface {
  async up(db: QueryRunner): Promise<void> {
    await db.query(`
      CREATE FUNCTION f_manual_mint_reservation() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (SELECT FROM thb_deposit WHERE id=NEW.deposit_id AND provider='manual')
           AND NOT EXISTS (SELECT FROM deposit_verification WHERE deposit_id=NEW.deposit_id AND rejection IS NULL) THEN
          RAISE EXCEPTION 'Manual mint requires verified evidence' USING
            ERRCODE='23514', CONSTRAINT='trg_manual_mint_reservation';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER trg_manual_mint_reservation BEFORE INSERT ON thb_mint
        FOR EACH ROW EXECUTE FUNCTION f_manual_mint_reservation();

      -- A reservation now exists before the Worker signs. It cannot prove settlement.
      CREATE FUNCTION f_manual_mint_settlement() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NOT EXISTS (
          SELECT FROM thb_mint m JOIN chain_event e ON e.id=m.chain_event_id
          WHERE m.deposit_id=NEW.id AND m.applied_at IS NOT NULL
            AND e.operation_id=m.operation_id AND e.tx_hash=m.tx_hash AND e.block_number=m.minted_block
            AND e.finalized_at IS NOT NULL AND e.orphaned_at IS NULL
        ) THEN
          RAISE EXCEPTION 'Manual mint requires final chain evidence' USING
            ERRCODE='23514', CONSTRAINT='trg_manual_mint_settlement';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER trg_manual_mint_settlement BEFORE UPDATE OF status ON thb_deposit
        FOR EACH ROW WHEN (NEW.provider='manual' AND NEW.status='MINTED' AND OLD.status='CONFIRMED')
        EXECUTE FUNCTION f_manual_mint_settlement();

      -- Recover unsigned jobs from BE-0803 without creating another operation or outbox row.
      INSERT INTO thb_mint(deposit_id,operation_id,amount_base,to_account,to_account_id)
      SELECT d.id,o.id,d.amount_base,'MERCHANT_THB','MERCHANT_THB:' || d.holder_id
        FROM thb_deposit d JOIN deposit_verification v ON v.deposit_id=d.id AND v.rejection IS NULL
        JOIN operation o ON o.subject_id=d.id AND o.kind='THB_MINT' AND o.actor_scope='system:deposits'
        JOIN operation_step s ON s.operation_id=o.id AND s.name='mint' AND s.raw_tx IS NULL
       WHERE d.provider='manual' AND d.status='CONFIRMED' AND o.status='PENDING' AND s.status='PENDING'
      ON CONFLICT (deposit_id) DO NOTHING;
    `);
  }

  async down(db: QueryRunner): Promise<void> {
    await db.query(`
      DROP TRIGGER trg_manual_mint_settlement ON thb_deposit;
      DROP FUNCTION f_manual_mint_settlement();
      DROP TRIGGER trg_manual_mint_reservation ON thb_mint;
      DROP FUNCTION f_manual_mint_reservation();
    `);
  }
}
