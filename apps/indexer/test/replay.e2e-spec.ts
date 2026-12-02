import { Pool } from 'pg';
import { indexerTransaction } from '../src/reader/lease';
import { ReplayBusy, withReplayLock } from '../src/replay/lock';
import { replayProjections } from '../src/replay/replay.service';

const databaseUrl = process.env.TEST_INDEXER_REPLAY_POSTGRES_URL;
const postgresSuite = databaseUrl ? describe : describe.skip;
const hex = (value: number, digits: number) =>
  '0x' + value.toString(16).padStart(digits, '0');
const hash = (value: number) => hex(value, 64);
const [zero, seller, buyer, coupon, point] = [0, 1, 2, 3, 4].map((value) =>
  hex(value, 40),
);

postgresSuite('Range replay on PostgreSQL', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl });
    const client = await pool.connect();
    try {
      await indexerTransaction(client, 'replay-fixture', async () => {
        await client.query(`
          INSERT INTO merchant (id, name, status, activated_at)
          VALUES ('replay-merchant', 'Replay Merchant', 'ACTIVE', now());
          INSERT INTO coupon_type
            (id, merchant_id, name, name_normalized, face_value, total_supply, starts_at, expires_at)
          VALUES ('replay-coupon', 'replay-merchant', 'Replay Coupon', 'replay coupon',
                  '1', 30, now(), now() + interval '1 day');
          INSERT INTO point_type (id, merchant_id, name, name_normalized, symbol, business_model, lot_policy)
          VALUES ('replay-point', 'replay-merchant', 'Replay Point', 'replay point',
                  'RPLAY', 2, 'FEFO_ONLY');
          INSERT INTO indexer_cursor (id, last_block)
          VALUES ('main', 0);
          UPDATE indexer_cursor SET lease_owner = 'replay-fixture', lease_until = now() + interval '1 minute';
        `);
        await client.query(
          `INSERT INTO coupon_type_chain (coupon_type_id, contract_address, chain_type_id, deployed_block, deployed_tx_hash)
           VALUES ('replay-coupon', $1, '1', 10, $2)`,
          [coupon, hash(201)],
        );
        await client.query(
          `INSERT INTO point_type_chain
             (point_type_id, contract_address, deployed_block, deployed_tx_hash,
              business_model, lot_policy, configured_block, configured_tx_hash)
           VALUES ('replay-point', $1, 9, $2, 2, 'FEFO_ONLY', 10, $3)`,
          [point, hash(202), hash(203)],
        );
        for (const number of [10, 11, 12]) {
          await client.query(
            'INSERT INTO raw_block (block_hash, block_number, parent_hash, timestamp, tx_count) VALUES ($1, $2, $3, $4, 2)',
            [hash(number), number, hash(number - 1), new Date(number * 1_000)],
          );
        }
        const entries = [
          {
            block: 10,
            address: coupon,
            name: 'CouponTransfer',
            from: zero,
            to: seller,
            amount: '10',
          },
          {
            block: 10,
            address: point,
            name: 'PointTransfer',
            from: zero,
            to: seller,
            amount: '100',
          },
          {
            block: 11,
            address: coupon,
            name: 'CouponTransfer',
            from: seller,
            to: buyer,
            amount: '2',
          },
          {
            block: 12,
            address: coupon,
            name: 'CouponTransfer',
            from: seller,
            to: buyer,
            amount: '1',
          },
        ];
        for (const [index, entry] of entries.entries()) {
          const args =
            entry.name === 'CouponTransfer'
              ? {
                  from: entry.from,
                  to: entry.to,
                  ids: ['1'],
                  values: [entry.amount],
                }
              : { from: entry.from, to: entry.to, value: entry.amount };
          await client.query(
            `INSERT INTO chain_event
               (id, block_number, block_hash, tx_hash, log_index, address, topic0,
                topics, data, block_timestamp, event_name, args)
             SELECT $1, block_number, block_hash, $2, $3, $4, $5, '[]',
                    decode('', 'hex'), timestamp, $6, $7
             FROM raw_block WHERE block_number = $8`,
            [
              'replay-' + index,
              hash(101 + index),
              index,
              entry.address,
              hash(900),
              entry.name,
              JSON.stringify(args),
              entry.block,
            ],
          );
        }
        await client.query(
          'UPDATE indexer_cursor SET last_block = 12, last_block_hash = $1',
          [hash(12)],
        );
        await client.query('SELECT f_apply_pending()');
        await client.query(
          'UPDATE indexer_cursor SET lease_owner = NULL, lease_until = NULL',
        );
      });
    } finally {
      client.release();
    }
  });

  afterAll(async () => {
    await pool.end();
  });

  it('rebuilds a selected projection using earlier and later applied events under the Indexer lock', async () => {
    const client = await pool.connect();
    const other = await pool.connect();
    try {
      await withReplayLock(client, async () => {
        const { rows } = await other.query(
          "SELECT pg_try_advisory_xact_lock(hashtext('indexer')) AS acquired",
        );
        expect(rows[0].acquired).toBe(false);
        await expect(replayProjections(other)).rejects.toBeInstanceOf(
          ReplayBusy,
        );
      });
      const snapshots = `SELECT
        (SELECT json_agg(e ORDER BY e.id) FROM chain_event e) AS events,
        (SELECT json_agg(c) FROM indexer_cursor c) AS cursor`;
      const before = (await client.query(snapshots)).rows[0];
      const balances =
        'SELECT holder_id, quantity, as_of_block FROM coupon_holding ORDER BY holder_id';
      const original = (await client.query(balances)).rows;
      expect(original.map((row) => row.quantity)).toEqual(['7', '3']);

      await client.query(
        "UPDATE coupon_holding SET quantity = '50' WHERE holder_id = $1",
        [seller],
      );
      await client.query("UPDATE point_balance SET amount = '99'");
      await expect(
        replayProjections(client, { fromBlock: '11', toBlock: '11' }),
      ).resolves.toMatchObject({
        fromBlock: '11',
        toBlock: '11',
        events: 3,
        couponTypes: 0,
      });
      expect((await client.query(balances)).rows).toEqual(original);
      expect(
        (await client.query('SELECT amount FROM point_balance')).rows,
      ).toEqual([{ amount: '99' }]);
      expect((await client.query(snapshots)).rows[0]).toEqual(before);

      await expect(
        replayProjections(client, { toBlock: '13' }),
      ).rejects.toMatchObject({
        constraint: 'replay_range_invalid',
      });
      await expect(replayProjections(other)).resolves.toMatchObject({
        fromBlock: '0',
        toBlock: '12',
        events: 4,
        couponTypes: 0,
      });
      expect((await client.query(balances)).rows).toEqual(original);
      expect(
        (await client.query('SELECT amount FROM point_balance')).rows,
      ).toEqual([{ amount: '100' }]);
      expect((await client.query(snapshots)).rows[0]).toEqual(before);

      await client.query(
        "DELETE FROM coupon_type_chain WHERE coupon_type_id = 'replay-coupon'",
      );
      await expect(
        replayProjections(client, { fromBlock: '11', toBlock: '11' }),
      ).rejects.toMatchObject({
        constraint: 'apply_unknown_coupon_type',
      });
      expect((await client.query(balances)).rows).toEqual(original);
      expect((await client.query(snapshots)).rows[0]).toEqual(before);
    } finally {
      other.release();
      client.release();
    }
  }, 15_000);
});
