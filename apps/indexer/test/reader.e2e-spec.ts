import { id } from 'ethers';
import { createServer, Server } from 'node:http';
import { Pool } from 'pg';
import hardhatCoupon = require('../src/decode/fixtures/hardhat-coupon-type-created.json');
import { FinalityService } from '../src/finality/finality.service';
import { ChainChanged, ChainReader } from '../src/reader/chain-reader';
import { IndexerLease, indexerTransaction } from '../src/reader/lease';
import { ReaderService } from '../src/reader/reader.service';
import { indexerSettings } from '../src/reader/settings';

const databaseUrl = process.env.TEST_INDEXER_POSTGRES_URL;
const postgresSuite = databaseUrl ? describe : describe.skip;
const hex = (value: number) => `0x${value.toString(16)}`;
const hash = (value: number) => `0x${value.toString(16).padStart(64, '0')}`;
const address = `0x${'1'.repeat(40)}`;
const couponMintedTopics = [
  id('CouponMinted(uint256,address,uint256)'),
  hash(1),
  `0x${'0'.repeat(24)}${address.slice(2)}`,
];

postgresSuite('Reader on PostgreSQL', () => {
  let pg: Pool;
  let server: Server;
  let rpcUrl: string;
  let head = 10;
  let headChanged = false;
  let duplicateConflict = true;
  let waitForLogs: Promise<void> | undefined;
  let fetchingLogs: (() => void) | undefined;
  const leases: IndexerLease[] = [];

  beforeAll(async () => {
    pg = new Pool({ connectionString: databaseUrl });
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const { method, params, id } = JSON.parse(
        Buffer.concat(chunks).toString(),
      );
      let result: unknown;
      switch (method) {
        case 'eth_chainId':
          result = hex(31337);
          break;
        case 'eth_blockNumber':
          result = hex(head);
          break;
        case 'eth_getBlockByNumber': {
          const number = Number(params[0]);
          result = {
            number: hex(number),
            hash: hash(number === 11 && headChanged ? 12 : number),
            parentHash: hash(number - 1),
            timestamp: hex(1_800_000_000 + number),
            transactions: [hash(100 + number)],
          };
          break;
        }
        case 'eth_getLogs': {
          fetchingLogs?.();
          await waitForLogs;
          const number = Number(params[0].blockHash);
          const first = {
            address,
            blockHash: hash(number),
            blockNumber: hex(number),
            transactionHash: hash(100 + number),
            logIndex: '0x0',
            topics: number === 11 ? [] : hardhatCoupon.topics,
            data: number === 10 ? hardhatCoupon.data : '0x1234',
            removed: false,
          };
          if (number === 13) {
            first.topics = couponMintedTopics;
            first.data = hash(1);
          }
          result = duplicateConflict
            ? [first, { ...first, data: '0x123456' }]
            : number === 12
            ? [first, first]
            : [first];
          break;
        }
        default:
          res.writeHead(400).end();
          return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const binding = server.address();
    if (!binding || typeof binding === 'string')
      throw new Error('RPC server is not listening');
    rpcUrl = `http://127.0.0.1:${binding.port}`;
  });

  afterAll(async () => {
    await Promise.all(leases.map((lease) => lease.onApplicationShutdown()));
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await pg.end();
  });

  function startReader(abi?: 'Coupon') {
    const settings = indexerSettings({
      DATABASE_URL: databaseUrl,
      RPC_URL: rpcUrl,
      CHAIN_ID: '31337',
      INDEXER_CONTRACT_ADDRESS: address,
      INDEXER_CONTRACT_ABI: abi,
      INDEXER_START_BLOCK: '10',
      INDEXER_START_BLOCK_HASH: hash(10),
      INDEXER_BATCH_SIZE: '2',
    });
    const lease = new IndexerLease(settings);
    leases.push(lease);
    return new ReaderService(
      new ChainReader(settings),
      lease,
      settings,
      new FinalityService(),
    );
  }

  async function position() {
    const { rows } = await pg.query(
      `SELECT last_block, last_block_hash, lease_owner,
          (SELECT count(*) FROM raw_block) AS blocks,
          (SELECT count(*) FROM chain_event) AS events
       FROM indexer_cursor WHERE id = 'main'`,
    );
    return rows[0];
  }

  it('commits logs and publishes a matching coupon after the configured confirmation depth', async () => {
    const reader = startReader();
    const other = startReader();
    await expect(reader.pollOnce()).rejects.toThrow(
      'Conflicting raw log identity',
    );
    expect(await position()).toEqual({
      last_block: '0',
      last_block_hash: null,
      lease_owner: null,
      blocks: '0',
      events: '0',
    });

    duplicateConflict = false;
    let releaseLog: () => void;
    waitForLogs = new Promise<void>((resolve) => {
      releaseLog = resolve;
    });
    const logRequested = new Promise<void>((resolve) => {
      fetchingLogs = resolve;
    });
    const active = reader.pollOnce();
    try {
      await logRequested;
      expect(await other.pollOnce()).toBe(0);
      const state = await position();
      expect(state.lease_owner).toBeTruthy();
      expect(state.last_block).toBe('0');
    } finally {
      releaseLog();
      await active;
    }
    expect(await position()).toEqual({
      last_block: '10',
      last_block_hash: hash(10),
      lease_owner: null,
      blocks: '1',
      events: '1',
    });

    const client = await pg.connect();
    try {
      await indexerTransaction(client, 'previous-indexer', async () => {
        await client.query(
          "UPDATE indexer_cursor SET lease_owner = 'previous-indexer', lease_until = now() + interval '1 minute'",
        );
      });
      head = 11;
      expect(await other.pollOnce()).toBe(0);
      await indexerTransaction(client, 'previous-indexer', async () => {
        await client.query(
          "UPDATE indexer_cursor SET lease_until = now() - interval '1 second'",
        );
      });
    } finally {
      client.release();
    }
    const restarted = startReader();
    expect(await restarted.pollOnce()).toBe(1);
    expect(await restarted.pollOnce()).toBe(0);
    const stored = await pg.query(
      "SELECT topics, encode(data, 'hex') AS data, event_name, args, decode_status, applied_at FROM chain_event ORDER BY block_number",
    );
    expect(stored.rows).toEqual(
      [
        { topics: hardhatCoupon.topics, data: hardhatCoupon.data.slice(2) },
        { topics: [], data: '1234' },
      ].map((raw) => ({
        ...raw,
        event_name: 'UNKNOWN',
        args: null,
        decode_status: 'UNPROCESSED',
        applied_at: null,
      })),
    );
    headChanged = true;
    await expect(restarted.pollOnce()).rejects.toBeInstanceOf(ChainChanged);
    expect(await position()).toEqual({
      last_block: '11',
      last_block_hash: hash(11),
      lease_owner: null,
      blocks: '2',
      events: '2',
    });

    await pg.query(`
      INSERT INTO merchant (id, name, status, activated_at)
      VALUES ('projector-merchant', 'Projector Merchant', 'ACTIVE', now());
      INSERT INTO coupon_type
        (id, merchant_id, name, name_normalized, face_value, total_supply, starts_at, expires_at)
      VALUES ('projector-coupon', 'projector-merchant', 'Hardhat Decoder Coupon',
              'hardhat decoder coupon', '1', 10, now(), now() + interval '1 day');
      INSERT INTO operation (id, actor_scope, kind, subject_id, payload)
      VALUES ('projector-create', 'merchant:projector-merchant', 'COUPON_TYPE_CREATE',
              'projector-coupon', '{}');
    `);
    await pg.query(
      `INSERT INTO operation_step (id, operation_id, step_index, name, tx_hash, raw_tx)
       VALUES ('projector-step', 'projector-create', 1, 'createCouponType', $1, decode('01', 'hex'))`,
      [hash(110)],
    );

    headChanged = false;
    const decoder = startReader('Coupon');
    expect(await decoder.pollOnce()).toBe(0);
    expect(await position()).toMatchObject({ last_block: '11', events: '2' });
    const pending = await pg.query(
      `SELECT applied_at, operation_id FROM chain_event WHERE tx_hash = $1`,
      [hash(110)],
    );
    expect(pending.rows[0]).toEqual({ applied_at: null, operation_id: null });
    await pg.query(`
      BEGIN;
      UPDATE operation_step SET status = 'SUBMITTED', submitted_at = now()
       WHERE id = 'projector-step';
      UPDATE operation SET status = 'SUBMITTED' WHERE id = 'projector-create';
      COMMIT;
    `);
    expect(await decoder.pollOnce()).toBe(0);
    head = 12;
    expect(await decoder.pollOnce()).toBe(1);
    expect(await decoder.pollOnce()).toBe(0);
    expect(await position()).toMatchObject({ last_block: '12', events: '3' });
    const decoded = await pg.query(
      "SELECT topics, encode(data, 'hex') AS data, event_name, args, decode_status, applied_at FROM chain_event ORDER BY block_number",
    );
    expect(decoded.rows).toEqual([
      {
        ...stored.rows[0],
        event_name: 'CouponTypeCreated',
        args: { typeId: '1', name: 'Hardhat Decoder Coupon' },
        decode_status: 'DECODED',
        applied_at: expect.any(Date),
      },
      {
        ...stored.rows[1],
        decode_status: 'UNKNOWN',
        applied_at: expect.any(Date),
      },
      {
        ...stored.rows[1],
        topics: hardhatCoupon.topics,
        decode_status: 'MALFORMED',
        applied_at: expect.any(Date),
      },
    ]);

    const projection = await pg.query(`
      SELECT c.contract_address, c.chain_type_id, c.deployed_tx_hash, c.deployed_block,
             t.status AS coupon_status, op.status AS op_status, s.status AS step_status,
             s.confirmed_at, e.operation_id, e.applied_at
      FROM coupon_type_chain c JOIN coupon_type t ON t.id = c.coupon_type_id
      JOIN operation op ON op.subject_id = t.id
      JOIN operation_step s ON s.operation_id = op.id
      JOIN chain_event e ON e.tx_hash = s.tx_hash
      WHERE t.id = 'projector-coupon'
    `);
    expect(projection.rows).toEqual([
      {
        contract_address: address,
        chain_type_id: '1',
        deployed_tx_hash: hash(110),
        deployed_block: '10',
        coupon_status: 'REQUESTED',
        op_status: 'CONFIRMED',
        step_status: 'CONFIRMED',
        confirmed_at: new Date(1_800_000_010_000),
        operation_id: 'projector-create',
        applied_at: expect.any(Date),
      },
    ]);
    const historySql = `SELECT to_status, actor, tx_hash
                        FROM operation_event WHERE operation_id = 'projector-create'
                        ORDER BY seq`;
    const history = await pg.query(historySql);
    expect(history.rows.map((row) => row.to_status)).toEqual([
      'PENDING',
      'SUBMITTED',
      'CONFIRMED',
    ]);
    expect(history.rows[2]).toMatchObject({
      actor: 'SYSTEM',
      tx_hash: hash(110),
    });

    await pg.query('SELECT f_replay_projections()');
    expect((await pg.query(historySql)).rows).toEqual(history.rows);
    const replayed = await pg.query(
      `SELECT chain_type_id, deployed_tx_hash FROM coupon_type_chain
       WHERE coupon_type_id = 'projector-coupon'`,
    );
    expect(replayed.rows).toEqual([
      { chain_type_id: '1', deployed_tx_hash: hash(110) },
    ]);

    async function finalityState() {
      const { rows } = await pg.query(`
        SELECT t.status AS coupon_status, t.live_at, op.status AS op_status,
          op.finalized_at AS op_finalized_at, s.status AS step_status,
          s.finalized_at AS step_finalized_at, e.finalized_at AS event_finalized_at
        FROM coupon_type t JOIN operation op ON op.subject_id = t.id
        JOIN operation_step s ON s.operation_id = op.id
        JOIN chain_event e ON e.tx_hash = s.tx_hash
        WHERE t.id = 'projector-coupon'
      `);
      return rows[0];
    }

    const waiting = {
      coupon_status: 'REQUESTED',
      live_at: null,
      op_status: 'CONFIRMED',
      op_finalized_at: null,
      step_status: 'CONFIRMED',
      step_finalized_at: null,
      event_finalized_at: null,
    };
    expect(await finalityState()).toEqual(waiting);
    expect(
      (await pg.query('SELECT f_finality_depth(now()) AS depth')).rows,
    ).toEqual([{ depth: 12 }]);
    await pg.query("DELETE FROM finality_config WHERE id = 'fin_v1'");
    await expect(
      pg.query(
        "UPDATE chain_event SET finalized_at = now() WHERE operation_id = 'projector-create'",
      ),
    ).rejects.toMatchObject({
      constraint: 'trg_event_finality_requires_policy',
    });

    await pg.query(`
      INSERT INTO finality_config (id, depth_blocks, effective_from) VALUES
        ('initial', 3, now() - interval '2 days'),
        ('future', 1, now() + interval '1 day')
    `);
    expect(await decoder.pollOnce()).toBe(0);
    expect(await finalityState()).toEqual(waiting);

    // Cursor is at block 12 and the creation event is at block 10.
    await pg.query(`
      INSERT INTO finality_config (id, depth_blocks, effective_from)
      VALUES ('active', 2, now() - interval '1 day')
    `);
    expect(await decoder.pollOnce()).toBe(0);
    const final = await finalityState();
    expect(final).toEqual({
      coupon_status: 'LIVE',
      live_at: expect.any(Date),
      op_status: 'FINALIZED',
      op_finalized_at: final.live_at,
      step_status: 'FINALIZED',
      step_finalized_at: final.live_at,
      event_finalized_at: final.live_at,
    });
    expect((await pg.query(historySql)).rows).toEqual([
      ...history.rows,
      { to_status: 'FINALIZED', actor: 'SYSTEM', tx_hash: hash(110) },
    ]);
    await expect(
      pg.query(
        "UPDATE chain_event SET orphaned_at = now() WHERE operation_id = 'projector-create'",
      ),
    ).rejects.toMatchObject({ constraint: 'trg_final_not_orphanable' });

    await pg.query(`
      INSERT INTO finality_config (id, depth_blocks, effective_from)
      VALUES ('increased', 20, now() - interval '1 hour')
    `);
    expect(await decoder.pollOnce()).toBe(0);
    expect(await finalityState()).toEqual(final);
    expect((await pg.query(historySql)).rows).toHaveLength(4);

    await pg.query(`
      INSERT INTO operation (id, actor_scope, kind, payload)
      VALUES ('projector-issue', 'merchant:projector-merchant', 'COUPON_ISSUE', '{}');
    `);
    await pg.query(
      `INSERT INTO operation_step (id, operation_id, step_index, name, tx_hash, raw_tx, status)
       VALUES ('projector-issue-step', 'projector-issue', 1, 'mint', $1, decode('01', 'hex'), 'SUBMITTED')`,
      [hash(113)],
    );
    await pg.query(
      "UPDATE operation SET status = 'SUBMITTED' WHERE id = 'projector-issue'",
    );
    head = 13;
    await expect(decoder.pollOnce()).rejects.toThrow(
      'projector_unsupported_coupon_issue',
    );
    expect(await position()).toMatchObject({
      last_block: '13',
      events: '4',
      lease_owner: null,
    });
    const unsupported = await pg.query(
      `SELECT event_name, decode_status, applied_at, operation_id FROM chain_event WHERE tx_hash = $1`,
      [hash(113)],
    );
    expect(unsupported.rows[0]).toEqual({
      event_name: 'CouponMinted',
      decode_status: 'DECODED',
      applied_at: null,
      operation_id: null,
    });
  }, 15_000);
});
