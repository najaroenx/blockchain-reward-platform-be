import { createServer, Server } from 'node:http';
import { Pool } from 'pg';
import hardhatCoupon = require('../src/decode/fixtures/hardhat-coupon-type-created.json');
import { FinalityService } from '../src/finality/finality.service';
import { ChainReader } from '../src/reader/chain-reader';
import { IndexerLease } from '../src/reader/lease';
import { ReaderService } from '../src/reader/reader.service';
import { indexerSettings } from '../src/reader/settings';

const databaseUrl = process.env.TEST_INDEXER_REORG_POSTGRES_URL;
const postgresSuite = databaseUrl ? describe : describe.skip;
const hex = (value: number) => `0x${value.toString(16)}`;
const hash = (value: number) => `0x${value.toString(16).padStart(64, '0')}`;
const address = hardhatCoupon.address;
const txHash = hardhatCoupon.transactionHash;

postgresSuite('Indexer reorg on PostgreSQL', () => {
  let pg: Pool;
  let server: Server;
  let rpcUrl: string;
  let head = 12;
  let branch: 'original' | 'replacement' | 'deep' = 'original';
  let rpcRequests = 0;
  const leases: IndexerLease[] = [];

  function blockHash(number: number) {
    if (number <= 10 || branch === 'original') return hash(number);
    if (branch === 'deep' && number >= 12) return hash(200 + number);
    return hash(100 + number);
  }

  beforeAll(async () => {
    pg = new Pool({ connectionString: databaseUrl });
    await pg.query(`
      INSERT INTO merchant (id, name, status, activated_at)
        VALUES ('reorg-merchant','Reorg Merchant','ACTIVE',now());
      INSERT INTO coupon_type
        (id, merchant_id, name, name_normalized, face_value, total_supply, starts_at, expires_at)
        VALUES ('reorg-coupon','reorg-merchant','Hardhat Decoder Coupon','hardhat decoder coupon',
          '1',10,now(),now()+interval '1 day');
      INSERT INTO operation (id, actor_scope, kind, subject_id, payload)
        VALUES ('reorg-operation','merchant:reorg-merchant','COUPON_TYPE_CREATE','reorg-coupon','{}');
      INSERT INTO finality_config (id, depth_blocks, effective_from)
        VALUES ('test-depth',2,now()-interval '1 day');
    `);
    await pg.query(
      `INSERT INTO operation_step (id, operation_id, step_index, name, raw_tx, tx_hash, status, submitted_at)
        VALUES ('reorg-step','reorg-operation',1,'createCouponType',decode('01','hex'),$1,'SUBMITTED',now())`,
      [txHash],
    );
    await pg.query(
      "UPDATE operation SET status = 'SUBMITTED' WHERE id = 'reorg-operation'",
    );

    server = createServer(async (request, response) => {
      rpcRequests++;
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const { method, params, id } = JSON.parse(
        Buffer.concat(chunks).toString(),
      );
      const logBlock =
        branch === 'original' ? 11 : branch === 'replacement' ? 12 : null;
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
          result =
            number <= head
              ? {
                  number: hex(number),
                  hash: blockHash(number),
                  parentHash: blockHash(number - 1),
                  timestamp: hex(1_800_000_000 + number),
                  transactions: number === logBlock ? [txHash] : [],
                }
              : null;
          break;
        }
        case 'eth_getLogs':
          result =
            logBlock !== null && params[0].blockHash === blockHash(logBlock)
              ? [
                  {
                    ...hardhatCoupon,
                    blockHash: blockHash(logBlock),
                    blockNumber: hex(logBlock),
                  },
                ]
              : [];
          break;
        default:
          response.writeHead(400).end();
          return;
      }
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const binding = server.address();
    if (!binding || typeof binding === 'string')
      throw new Error('RPC server is not listening');
    rpcUrl = 'http://127.0.0.1:' + binding.port;
  });

  afterAll(async () => {
    await Promise.all(leases.map((lease) => lease.onApplicationShutdown()));
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
    await pg.end();
  });

  function startReader() {
    const settings = indexerSettings({
      DATABASE_URL: databaseUrl,
      RPC_URL: rpcUrl,
      CHAIN_ID: '31337',
      INDEXER_CONTRACT_ADDRESS: address,
      INDEXER_CONTRACT_ABI: 'Coupon',
      INDEXER_START_BLOCK: '10',
      INDEXER_START_BLOCK_HASH: hash(10),
      INDEXER_BATCH_SIZE: '4',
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

  async function state() {
    const { rows } = await pg.query(`
      SELECT op.status AS operation, s.status AS step, t.status AS coupon, m.deployed_block,
        c.last_block, c.last_block_hash, c.review_reorg_id
      FROM operation op JOIN operation_step s ON s.operation_id = op.id
      JOIN coupon_type t ON t.id = op.subject_id
      LEFT JOIN coupon_type_chain m ON m.coupon_type_id = t.id
      CROSS JOIN indexer_cursor c WHERE op.id = 'reorg-operation'
    `);
    return rows[0];
  }

  it('rolls back a shallow fork, accepts a re-included transaction and persists a finality hold', async () => {
    const reader = startReader();
    expect(await reader.pollOnce()).toBe(3);
    expect(await state()).toMatchObject({
      operation: 'CONFIRMED',
      step: 'CONFIRMED',
      coupon: 'REQUESTED',
      deployed_block: '11',
      last_block: '12',
      review_reorg_id: null,
    });
    await pg.query(
      'INSERT INTO projection_watermark (last_block, last_block_at) VALUES (12, now())',
    );

    // An RPC that is behind the cursor does not provide evidence of a fork.
    head = 10;
    expect(await reader.pollOnce()).toBe(0);
    expect((await state()).last_block).toBe('12');
    head = 12;
    branch = 'replacement';
    expect(await reader.pollOnce()).toBe(0);
    expect(await state()).toMatchObject({
      operation: 'ORPHANED',
      step: 'ORPHANED',
      coupon: 'REQUESTED',
      deployed_block: null,
      last_block: '10',
      last_block_hash: hash(10),
    });
    expect(
      (await pg.query('SELECT last_block FROM projection_watermark')).rows,
    ).toEqual([{ last_block: '10' }]);

    expect(await reader.pollOnce()).toBe(2);
    expect(await state()).toMatchObject({
      operation: 'CONFIRMED',
      step: 'CONFIRMED',
      deployed_block: '12',
      last_block: '12',
      last_block_hash: hash(112),
    });
    const events = (
      await pg.query(
        'SELECT block_hash, orphaned_at, applied_at, operation_id FROM chain_event WHERE tx_hash = $1 ORDER BY block_number',
        [txHash],
      )
    ).rows;
    expect(events).toEqual([
      {
        block_hash: hash(11),
        orphaned_at: expect.any(Date),
        applied_at: null,
        operation_id: 'reorg-operation',
      },
      {
        block_hash: hash(112),
        orphaned_at: null,
        applied_at: expect.any(Date),
        operation_id: 'reorg-operation',
      },
    ]);

    head = 14;
    expect(await reader.pollOnce()).toBe(2);
    const final = await state();
    expect(final).toMatchObject({
      operation: 'FINALIZED',
      step: 'FINALIZED',
      coupon: 'LIVE',
      deployed_block: '12',
      last_block: '14',
    });
    branch = 'deep';
    expect(await reader.pollOnce()).toBe(0);
    expect(await state()).toEqual({
      ...final,
      review_reorg_id: expect.any(String),
    });

    const calls = rpcRequests;
    branch = 'replacement';
    head = 16;
    expect(await startReader().pollOnce()).toBe(0);
    expect(rpcRequests).toBe(calls);
    const reorgs = (
      await pg.query(
        'SELECT outcome, fork_block, depth FROM reorg_log ORDER BY detected_at',
      )
    ).rows;
    expect(reorgs).toEqual([
      { outcome: 'ROLLED_BACK', fork_block: '11', depth: 2 },
      { outcome: 'MANUAL_REVIEW', fork_block: '12', depth: 3 },
    ]);
    expect(
      (
        await pg.query(
          'SELECT to_status FROM operation_event WHERE operation_id = $1 ORDER BY seq',
          ['reorg-operation'],
        )
      ).rows.map((row) => row.to_status),
    ).toEqual([
      'PENDING',
      'SUBMITTED',
      'CONFIRMED',
      'ORPHANED',
      'SUBMITTED',
      'CONFIRMED',
      'FINALIZED',
    ]);
  }, 15_000);
});
