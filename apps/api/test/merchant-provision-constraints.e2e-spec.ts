import { createHash, randomUUID } from 'node:crypto';
import { Client } from 'pg';

const sha = (value: string) =>
  `0x${createHash('sha256').update(value).digest('hex')}`;
const blockHash = (block: number) => sha(`provision-block-${block}`);

/**
 * FEAT-01 database guarantees for MERCHANT_PROVISION (migration 1732600000044).
 * Every case runs in a transaction that is rolled back.
 */
describe('merchant provision constraints (e2e, raw SQL)', () => {
  let db: Client;
  let merchantId: string;
  let operationId: string;

  const stepStatus = (index: number, status: string) =>
    db.query(
      `UPDATE operation_step
          SET status = $3, raw_tx = decode('01', 'hex'), tx_hash = $4
        WHERE operation_id = $1 AND step_index = $2`,
      [operationId, index, status, sha(`${operationId}:${index}`)],
    );
  const operationStatus = async (...statuses: string[]) => {
    for (const status of statuses)
      await db.query('UPDATE operation SET status = $2 WHERE id = $1', [
        operationId,
        status,
      ]);
  };
  const walletLive = () =>
    db.query(
      "UPDATE wallet SET status = 'LIVE', live_at = now() WHERE owner_id = $1",
      [merchantId],
    );
  const activate = () =>
    db.query(
      "UPDATE merchant SET status = 'ACTIVE', activated_at = now() WHERE id = $1",
      [merchantId],
    );

  async function expectRejected(
    action: () => Promise<unknown>,
    constraint: string,
  ): Promise<void> {
    await db.query('SAVEPOINT attempt');
    await expect(action()).rejects.toMatchObject({ code: '23514', constraint });
    await db.query('ROLLBACK TO SAVEPOINT attempt');
  }

  beforeAll(async () => {
    db = new Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
  });

  afterAll(() => db.end());

  beforeEach(async () => {
    await db.query('BEGIN');
    merchantId = `mch_${randomUUID()}`;
    await db.query(
      "INSERT INTO merchant (id, name) VALUES ($1, 'Provision test')",
      [merchantId],
    );
    await db.query(
      `INSERT INTO wallet (id, address, key_ref, owner_kind, owner_id)
       VALUES ($1, $2, 'kms/provision-test', 'MERCHANT', $3)`,
      [`wal_${randomUUID()}`, sha(merchantId).slice(0, 42), merchantId],
    );
    operationId = `op_${randomUUID()}`;
    await db.query(
      `INSERT INTO operation (id, actor_scope, kind, subject_id, payload)
       VALUES ($1, $2, 'MERCHANT_PROVISION', $3, '{}')`,
      [operationId, `merchant:${merchantId}`, merchantId],
    );
    await db.query(
      `INSERT INTO operation_step (id, operation_id, step_index, name)
       VALUES ($1 || ':1', $1, 1, 'whitelistMerchant'),
              ($1 || ':2', $1, 2, 'setApprovalForAll')`,
      [operationId],
    );
  });

  afterEach(() => db.query('ROLLBACK'));

  describe('step order', () => {
    it.each([
      'PENDING',
      'SUBMITTED',
      'CONFIRMED',
      'ORPHANED',
      'CHAIN_REVERTED',
    ])(
      'keeps setApprovalForAll PENDING while whitelistMerchant is %s',
      async (status) => {
        await stepStatus(1, status);
        await expectRejected(
          () => stepStatus(2, 'SUBMITTED'),
          'trg_step_order_gate',
        );
      },
    );

    it('releases setApprovalForAll once whitelistMerchant is FINALIZED', async () => {
      await stepStatus(1, 'FINALIZED');
      await stepStatus(2, 'SUBMITTED');
    });
  });

  describe('activation', () => {
    it.each([
      ['step 1 is not FINALIZED', 'ORPHANED', 'FINALIZED', true],
      ['step 2 is not FINALIZED', 'FINALIZED', 'CONFIRMED', true],
      ['the wallet is not LIVE', 'FINALIZED', 'FINALIZED', false],
    ])(
      'rejects ACTIVE while %s',
      async (_case, first: string, second: string, live: boolean) => {
        // Step 2 can only advance behind a FINALIZED step 1, so step 1 takes its state last.
        await stepStatus(1, 'FINALIZED');
        await stepStatus(2, second);
        await stepStatus(1, first);
        await operationStatus('SUBMITTED', 'CONFIRMED');
        if (live) await walletLive();
        await expectRejected(activate, 'trg_merchant_activation_guard');
      },
    );

    it.each([
      ['SUBMITTED', ['SUBMITTED']],
      ['MANUAL_REVIEW', ['SUBMITTED', 'MANUAL_REVIEW']],
    ])(
      'rejects ACTIVE while the operation is %s',
      async (_status, statuses: string[]) => {
        await stepStatus(1, 'FINALIZED');
        await stepStatus(2, 'FINALIZED');
        await walletLive();
        await operationStatus(...statuses);
        await expectRejected(activate, 'trg_merchant_activation_guard');
      },
    );

    it('allows ACTIVE when both steps are FINALIZED and the wallet is LIVE', async () => {
      await stepStatus(1, 'FINALIZED');
      await stepStatus(2, 'FINALIZED');
      await operationStatus('SUBMITTED', 'CONFIRMED');
      await walletLive();
      await activate();
      const { rows } = await db.query(
        'SELECT status FROM merchant WHERE id = $1',
        [merchantId],
      );
      expect(rows).toEqual([{ status: 'ACTIVE' }]);
    });

    it('leaves merchants without a provision operation alone', async () => {
      merchantId = `mch_${randomUUID()}`;
      await db.query(
        "INSERT INTO merchant (id, name) VALUES ($1, 'Pre-FEAT-01 shop')",
        [merchantId],
      );
      await activate();
    });
  });

  describe('indexer functions', () => {
    const contract = sha('provision-marketplace').slice(0, 42);
    const owner = 'provision-test';
    // Above any block other suites leave behind, which would also trigger a review.
    const eventBlock = 1_000_000_000_000;

    async function readBlock(block: number): Promise<void> {
      await db.query(
        `INSERT INTO raw_block (block_number, block_hash, parent_hash, "timestamp")
         VALUES ($1, $2, $3, now())`,
        [block, blockHash(block), blockHash(block - 1)],
      );
      await db.query(
        "UPDATE indexer_cursor SET last_block = $1, last_block_hash = $2 WHERE id = 'main'",
        [block, blockHash(block)],
      );
    }

    async function insertWhitelistedEvent(linked: boolean): Promise<string> {
      const id = `ce_${randomUUID()}`;
      await db.query(
        `INSERT INTO chain_event
           (id, block_number, block_hash, tx_hash, log_index, address, topic0,
            topics, data, block_timestamp, event_name, args, decode_status, operation_id)
         SELECT $1, block_number, block_hash, $2, 0, $3, $4, '[]', decode('', 'hex'),
                "timestamp", 'AddressWhitelisted', '{}', 'DECODED', $5
           FROM raw_block WHERE block_number = $6 AND orphaned_at IS NULL`,
        [
          id,
          sha(`${operationId}:1`),
          contract,
          sha('AddressWhitelisted'),
          linked ? operationId : null,
          eventBlock,
        ],
      );
      return id;
    }

    beforeEach(async () => {
      await db.query(
        `INSERT INTO finality_config (id, depth_blocks, effective_from)
         VALUES ('provision-test', 2, now())`,
      );
      await db.query("SELECT set_config('app.indexer_owner', $1, true)", [
        owner,
      ]);
      await db.query(
        "INSERT INTO indexer_cursor (id, last_block, contract_address) VALUES ('main', 0, $1)",
        [contract],
      );
      await db.query(
        `UPDATE indexer_cursor
            SET lease_owner = $1, lease_until = now() + interval '1 hour'
          WHERE id = 'main'`,
        [owner],
      );
      await readBlock(eventBlock - 1);
      await readBlock(eventBlock);
      await stepStatus(1, 'SUBMITTED');
      await db.query(
        "UPDATE operation SET status = 'SUBMITTED' WHERE id = $1",
        [operationId],
      );
    });

    it('leaves MERCHANT_PROVISION events to the receipt projector', async () => {
      const eventId = await insertWhitelistedEvent(false);

      const pending = await db.query(
        'SELECT f_apply_decoded_pending(10) AS applied',
      );
      expect(pending.rows).toEqual([{ applied: 0 }]);
      const direct = await db.query('SELECT f_apply_event($1) AS applied', [
        eventId,
      ]);
      expect(direct.rows).toEqual([{ applied: false }]);
      const event = await db.query(
        'SELECT applied_at, operation_id FROM chain_event WHERE id = $1',
        [eventId],
      );
      expect(event.rows).toEqual([{ applied_at: null, operation_id: null }]);
    });

    it('does not let provision events use up the pending batch', async () => {
      await insertWhitelistedEvent(false);
      const later = `ce_${randomUUID()}`;
      await db.query(
        `INSERT INTO chain_event
           (id, block_number, block_hash, tx_hash, log_index, address, topic0,
            topics, data, block_timestamp, decode_status)
         SELECT $1, block_number, block_hash, $2, 1, $3, $4, '[]', decode('', 'hex'),
                "timestamp", 'UNKNOWN'
           FROM raw_block WHERE block_number = $5 AND orphaned_at IS NULL`,
        [later, sha(later), contract, sha('Unrelated'), eventBlock],
      );

      const { rows } = await db.query(
        'SELECT f_apply_decoded_pending(1) AS applied',
      );
      expect(rows).toEqual([{ applied: 1 }]);
    });

    it('holds a reorg across a finalized provision event for review', async () => {
      const eventId = await insertWhitelistedEvent(true);
      await readBlock(eventBlock + 1);
      await readBlock(eventBlock + 2);
      await db.query(
        'UPDATE chain_event SET applied_at = now() WHERE id = $1',
        [eventId],
      );
      await db.query(
        'UPDATE chain_event SET finalized_at = now() WHERE id = $1',
        [eventId],
      );

      const {
        rows: [{ id }],
      } = await db.query('SELECT f_handle_reorg($1, $2) AS id', [
        eventBlock,
        owner,
      ]);
      const log = await db.query(
        'SELECT outcome, note FROM reorg_log WHERE id = $1',
        [id],
      );
      expect(log.rows).toEqual([
        {
          outcome: 'MANUAL_REVIEW',
          note: 'finalized merchant provision state in the orphaned range',
        },
      ]);
    });

    it('rolls back a reorg that only touches an unfinalized provision event', async () => {
      const eventId = await insertWhitelistedEvent(true);
      await db.query(
        'UPDATE chain_event SET applied_at = now() WHERE id = $1',
        [eventId],
      );

      const {
        rows: [{ id }],
      } = await db.query('SELECT f_handle_reorg($1, $2) AS id', [
        eventBlock,
        owner,
      ]);
      const log = await db.query(
        'SELECT outcome, note FROM reorg_log WHERE id = $1',
        [id],
      );
      expect(log.rows).toEqual([{ outcome: 'ROLLED_BACK', note: null }]);
      const step = await db.query(
        'SELECT status FROM operation_step WHERE operation_id = $1 AND step_index = 1',
        [operationId],
      );
      expect(step.rows).toEqual([{ status: 'ORPHANED' }]);
    });
  });
});
