import { createServer, Server } from 'node:http';
import { Pool } from 'pg';
import hardhatCoupon = require('../src/decode/fixtures/hardhat-coupon-type-created.json');
import { ChainChanged, ChainReader } from '../src/reader/chain-reader';
import { IndexerLease, indexerTransaction } from '../src/reader/lease';
import { ReaderService } from '../src/reader/reader.service';
import { indexerSettings } from '../src/reader/settings';

const databaseUrl = process.env.TEST_INDEXER_POSTGRES_URL;
const postgresSuite = databaseUrl ? describe : describe.skip;
const hex = (value: number) => `0x${value.toString(16)}`;
const hash = (value: number) => `0x${value.toString(16).padStart(64, '0')}`;
const address = `0x${'1'.repeat(40)}`;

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
    return new ReaderService(new ChainReader(settings), lease, settings);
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

  it('commits raw logs with the cursor, excludes concurrent readers and resumes safely', async () => {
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

    headChanged = false;
    const decoder = startReader('Coupon');
    expect(await decoder.pollOnce()).toBe(0);
    expect(await position()).toMatchObject({ last_block: '11', events: '2' });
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
      },
      { ...stored.rows[1], decode_status: 'UNKNOWN' },
      {
        ...stored.rows[1],
        topics: hardhatCoupon.topics,
        decode_status: 'MALFORMED',
      },
    ]);
  }, 15_000);
});
