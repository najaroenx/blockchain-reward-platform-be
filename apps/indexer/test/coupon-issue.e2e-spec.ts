import { Interface } from 'ethers';
import { Pool, PoolClient } from 'pg';
import CouponAbi = require('../../../legacy-python/src/marketplace/infrastructure/blockchain/abi/Coupon.json');
import { decodeLog } from '../src/decode/decode';
import { indexerTransaction } from '../src/reader/lease';

const url = process.env.TEST_COUPON_ISSUE_PROJECTOR_POSTGRES_URL;
const postgresSuite = url ? describe : describe.skip;
const hex = (n: number, width: number) =>
  '0x' + n.toString(16).padStart(width, '0');
const hash = (n: number) => hex(n, 64);
const [contract, recipient, stranger] = [1, 2, 3].map((n) => hex(n, 40));
const abi = new Interface(CouponAbi);
const owner = 'coupon-issue-test';

postgresSuite('Coupon Issue Projector on PostgreSQL', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: url });
    const client = await pool.connect();
    try {
      await indexerTransaction(client, owner, async () => {
        await client.query(`
          INSERT INTO merchant (id,name,status,activated_at) VALUES ('mch','Merchant','ACTIVE',now());
          INSERT INTO coupon_type
            (id,merchant_id,name,name_normalized,face_value,total_supply,starts_at,expires_at,status,live_at)
            VALUES ('ct','mch','Coupon','coupon','1',10,now(),now()+interval '1 day','LIVE',now());
          INSERT INTO indexer_cursor (id,last_block) VALUES ('main',0);
          UPDATE indexer_cursor SET lease_owner = 'coupon-issue-test', lease_until = now()+interval '10 minutes', contract_address = '${contract}';
        `);
        await client.query(
          `INSERT INTO coupon_type_chain (coupon_type_id,contract_address,chain_type_id,deployed_block,deployed_tx_hash)
           VALUES ('ct',$1,'7',10,$2)`,
          [contract, hash(9)],
        );
        await client.query(
          `INSERT INTO wallet (id,address,key_ref,owner_kind,owner_id,status,live_at)
           VALUES ('wal',$1,'test-key','MERCHANT','mch','LIVE',now())`,
          [recipient],
        );
        await plan(client, 'op', [1, 2], [101, 102]);
        await plan(client, 'wrong-wallet', [1], [103]);
        await addBlock(client, 10, 10, 9);
        await addBlock(client, 11, 11, 10);
        await addMint(client, 11, 101, recipient, 1);
      });
    } finally {
      client.release();
    }
  });

  afterAll(async () => {
    await pool.end();
  });

  async function plan(
    client: PoolClient,
    id: string,
    counts: number[],
    hashes: number[],
  ) {
    await client.query(
      `
      INSERT INTO operation (id,actor_scope,kind,subject_id,payload)
      VALUES ($1,'merchant:mch','COUPON_ISSUE','ct','{}')
    `,
      [id],
    );
    await client.query(
      "INSERT INTO issue_batch (id,coupon_type_id,operation_id,quantity) VALUES ($1,'ct',$1,$2)",
      [id, counts.reduce((sum, count) => sum + count, 0)],
    );
    for (const [index, count] of counts.entries()) {
      await client.query(
        `
        INSERT INTO operation_step (id,operation_id,step_index,name,mint_count,raw_tx,tx_hash,status)
        VALUES ($1,$2,$3,$4,$5,decode('01','hex'),$6,'SUBMITTED')
      `,
        [
          `${id}:${index}`,
          id,
          index + 1,
          `mintCoupon:${index + 1}`,
          count,
          hash(hashes[index]),
        ],
      );
    }
    await client.query(
      "UPDATE operation SET status = 'SUBMITTED' WHERE id = $1",
      [id],
    );
  }

  async function addBlock(
    client: PoolClient,
    height: number,
    block: number,
    parent: number,
  ) {
    await client.query(
      'INSERT INTO raw_block (block_hash,block_number,parent_hash,timestamp,tx_count) VALUES ($1,$2,$3,$4,1)',
      [hash(block), height, hash(parent), new Date(height * 1000)],
    );
    await client.query(
      'UPDATE indexer_cursor SET last_block = $1, last_block_hash = $2',
      [height, hash(block)],
    );
  }

  async function addMint(
    client: PoolClient,
    block: number,
    tx: number,
    to: string,
    amount: number,
  ) {
    const zero = hex(0, 40);
    const logs = [
      abi.encodeEventLog(abi.getEvent('TransferSingle'), [
        recipient,
        zero,
        to,
        7,
        amount,
      ]),
      abi.encodeEventLog(abi.getEvent('CouponMinted'), [7, to, amount]),
    ];
    for (const [index, log] of logs.entries()) {
      const event = decodeLog('Coupon', log.topics, log.data);
      await client.query(
        `
        INSERT INTO chain_event (id,block_number,block_hash,tx_hash,log_index,address,topic0,
          topics,data,block_timestamp,event_name,args,decode_status)
        SELECT $1,block_number,block_hash,$2,$3,$4,$5,$6,$7,timestamp,$8,$9,$10
          FROM raw_block WHERE block_hash = $11
      `,
        [
          `${block}:${index}`,
          hash(tx),
          index,
          contract,
          log.topics[0],
          JSON.stringify(log.topics),
          Buffer.from(log.data.slice(2), 'hex'),
          event.name,
          JSON.stringify(event.args),
          event.status,
          hash(block),
        ],
      );
    }
  }

  async function holding() {
    const { rows } = await pool.query(
      'SELECT holder_kind, holder_id, quantity FROM coupon_holding',
    );
    return rows;
  }

  it('confirms a whole mint batch, replays only the mint and restores a re-included step', async () => {
    expect(
      (await pool.query('SELECT f_apply_decoded_pending(100) AS count')).rows,
    ).toEqual([{ count: 1 }]);
    expect(await holding()).toEqual([
      { holder_kind: 'MERCHANT', holder_id: 'mch', quantity: '1' },
    ]);
    expect(
      (await pool.query("SELECT status FROM operation WHERE id = 'op'")).rows,
    ).toEqual([{ status: 'SUBMITTED' }]);

    const client = await pool.connect();
    try {
      await indexerTransaction(client, owner, async () => {
        await addBlock(client, 12, 12, 11);
        await addMint(client, 12, 102, recipient, 2);
      });
      expect(
        (await pool.query('SELECT f_apply_decoded_pending(100) AS count')).rows,
      ).toEqual([{ count: 1 }]);
      expect(
        (await pool.query("SELECT status FROM operation WHERE id = 'op'")).rows,
      ).toEqual([{ status: 'CONFIRMED' }]);
      const projected = [
        { holder_kind: 'MERCHANT', holder_id: 'mch', quantity: '3' },
      ];
      expect(await holding()).toEqual(projected);
      expect(
        (
          await pool.query(
            "SELECT count(*)::int AS count FROM chain_event WHERE event_name = 'TransferSingle' AND applied_at IS NOT NULL",
          )
        ).rows,
      ).toEqual([{ count: 0 }]);
      await pool.query('SELECT * FROM f_replay_projection_range(12, 12)');
      expect(await holding()).toEqual(projected);
      await pool.query('SELECT f_replay_projections()');
      expect(await holding()).toEqual(projected);

      await indexerTransaction(client, owner, async () => {
        await client.query('SELECT f_handle_reorg(12, $1)', [owner]);
      });
      expect(await holding()).toEqual([
        { holder_kind: 'MERCHANT', holder_id: 'mch', quantity: '1' },
      ]);
      expect(
        (await pool.query("SELECT status FROM operation WHERE id = 'op'")).rows,
      ).toEqual([{ status: 'ORPHANED' }]);

      await indexerTransaction(client, owner, async () => {
        await addBlock(client, 12, 112, 11);
        await addMint(client, 112, 102, recipient, 2);
      });
      expect(
        (await pool.query('SELECT f_apply_decoded_pending(100) AS count')).rows,
      ).toEqual([{ count: 1 }]);
      expect(await holding()).toEqual(projected);
      expect(
        (await pool.query("SELECT status FROM operation WHERE id = 'op'")).rows,
      ).toEqual([{ status: 'CONFIRMED' }]);

      await indexerTransaction(client, owner, async () => {
        await addBlock(client, 13, 113, 112);
        await addMint(client, 113, 103, stranger, 1);
      });
      await expect(
        pool.query('SELECT f_apply_decoded_pending(100)'),
      ).rejects.toMatchObject({
        constraint: 'projector_coupon_issue_batch_mismatch',
      });
      expect(await holding()).toEqual(projected);
      expect(
        (
          await pool.query(
            "SELECT status FROM operation WHERE id = 'wrong-wallet'",
          )
        ).rows,
      ).toEqual([{ status: 'SUBMITTED' }]);
    } finally {
      client.release();
    }
  }, 15_000);
});
