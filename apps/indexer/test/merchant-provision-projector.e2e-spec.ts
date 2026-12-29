import { keccak256, toBeHex, Wallet, zeroPadValue } from 'ethers';
import { randomUUID } from 'node:crypto';
import { createServer, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Pool } from 'pg';
import { contractInterfaces } from '../src/decode/decode';
import { FinalityService } from '../src/finality/finality.service';
import * as projector from '../src/projector/merchant-provision';
import { ChainReader } from '../src/reader/chain-reader';
import { IndexerLease } from '../src/reader/lease';
import { ReaderService } from '../src/reader/reader.service';
import { indexerSettings } from '../src/reader/settings';

// Needs its own migrated PostgreSQL 17 database: every test empties the Indexer tables.
const databaseUrl = process.env.TEST_INDEXER_MERCHANT_POSTGRES_URL;
const postgresSuite = databaseUrl ? describe : describe.skip;

const chainId = 31337;
const depth = 2;
const startBlock = 10;
const coupon = '0x1111111111111111111111111111111111111111';
const marketplace = '0x2222222222222222222222222222222222222222';
const stranger = '0x4444444444444444444444444444444444444444';
const { Coupon, Marketplace } = contractInterfaces;
const hex = (value: number) => `0x${value.toString(16)}`;

interface Tx {
  hash: string;
  from: string;
  to: string;
  status: 0 | 1;
  logs: { address: string; topics: unknown[]; data: string }[];
}
interface Block {
  hash: string;
  parentHash: string;
  txs: Tx[];
}

/** A chain the test can extend and fork; served over JSON-RPC like a node. */
class FakeChain {
  private branch = 1;
  private readonly blocks = new Map<number, Block>();
  readonly calls: Record<string, number> = {};
  linkedCoupon = coupon;

  constructor() {
    this.mine();
  }
  get head() {
    return startBlock - 1 + this.blocks.size;
  }
  get startHash() {
    return this.blocks.get(startBlock).hash;
  }
  /** Adds one block and returns its number. */
  mine(...txs: Tx[]) {
    const number = this.head + 1;
    this.blocks.set(number, {
      hash: zeroPadValue(toBeHex(this.branch * 1_000_000 + number), 32),
      parentHash: this.blocks.get(number - 1)?.hash ?? zeroPadValue('0x01', 32),
      txs,
    });
    return number;
  }
  /** Drops this block and everything above it; later blocks belong to a new branch. */
  fork(from: number) {
    for (let number = this.head; number >= from; number--)
      this.blocks.delete(number);
    this.branch++;
  }
  private logs(number: number, { hash, txs }: Block) {
    let index = 0;
    return txs.flatMap((tx) =>
      tx.logs.map((log) => ({
        ...log,
        blockHash: hash,
        blockNumber: hex(number),
        transactionHash: tx.hash,
        logIndex: hex(index++),
        removed: false,
      })),
    );
  }
  answer(method: string, params: any[]): unknown {
    this.calls[method] = (this.calls[method] ?? 0) + 1;
    switch (method) {
      case 'eth_chainId':
        return hex(chainId);
      case 'eth_blockNumber':
        return hex(this.head);
      case 'eth_getBlockByNumber': {
        const number = Number(params[0]);
        const block = this.blocks.get(number);
        return block
          ? {
              number: hex(number),
              hash: block.hash,
              parentHash: block.parentHash,
              timestamp: hex(1_800_000_000 + number),
              transactions: block.txs.map((tx) => tx.hash),
            }
          : null;
      }
      case 'eth_getLogs':
        for (const [number, block] of this.blocks)
          if (block.hash === params[0].blockHash)
            return this.logs(number, block).filter(
              (log) => log.address === params[0].address,
            );
        return [];
      case 'eth_getTransactionReceipt':
        for (const [number, block] of this.blocks) {
          const tx = block.txs.find(({ hash }) => hash === params[0]);
          if (tx)
            return {
              transactionHash: tx.hash,
              blockNumber: hex(number),
              blockHash: block.hash,
              from: tx.from,
              to: tx.to,
              status: hex(tx.status),
              logs: this.logs(number, block).filter(
                (log) => log.transactionHash === tx.hash,
              ),
            };
        }
        return null;
      case 'eth_call':
        return Marketplace.encodeFunctionResult('couponContract', [
          this.linkedCoupon,
        ]);
      default:
        throw new Error(`Unexpected RPC method ${method}`);
    }
  }
}

interface Shop {
  merchantId: string;
  operationId: string;
  wallet: ReturnType<typeof Wallet.createRandom>;
}

postgresSuite('Merchant provision projector on PostgreSQL', () => {
  const owner = Wallet.createRandom();
  let pg: Pool;
  let server: Server;
  let chain: FakeChain;
  let ownerNonce: number;
  const leases: IndexerLease[] = [];

  beforeAll(async () => {
    pg = new Pool({ connectionString: databaseUrl });
    server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const { method, params, id } = JSON.parse(String(Buffer.concat(chunks)));
      response.setHeader('Content-Type', 'application/json');
      response.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: chain.answer(method, params),
        }),
      );
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  });

  beforeEach(async () => {
    chain = new FakeChain();
    ownerNonce = 0;
    await pg.query(
      `TRUNCATE merchant, wallet, signer, operation, chain_event, raw_block,
                indexer_cursor, reorg_log, finality_config CASCADE`,
    );
    await pg.query(
      `INSERT INTO finality_config (id, depth_blocks, effective_from)
       VALUES ('provision-depth', $1, now())`,
      [depth],
    );
  });

  afterEach(async () => {
    await Promise.all(
      leases.splice(0).map((lease) => lease.onApplicationShutdown()),
    );
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    await pg.end();
  });

  function startReader(primary: 'Coupon' | 'Marketplace' = 'Coupon') {
    const settings = indexerSettings({
      DATABASE_URL: databaseUrl,
      RPC_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      CHAIN_ID: String(chainId),
      INDEXER_CONTRACT_ADDRESS: primary === 'Coupon' ? coupon : marketplace,
      INDEXER_CONTRACT_ABI: primary,
      MARKETPLACE_CONTRACT_ADDRESS: marketplace,
      COUPON_CONTRACT_ADDRESS: coupon,
      INDEXER_START_BLOCK: String(startBlock),
      INDEXER_START_BLOCK_HASH: chain.startHash,
      INDEXER_BATCH_SIZE: '25',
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

  /** The rows the API writes for POST /v1/merchants. */
  async function onboard(): Promise<Shop> {
    const id = randomUUID();
    const shop = {
      merchantId: `mch_${id}`,
      operationId: `op_${id}`,
      wallet: Wallet.createRandom(),
    };
    await pg.query("INSERT INTO merchant (id, name) VALUES ($1, 'Shop')", [
      shop.merchantId,
    ]);
    await pg.query(
      `INSERT INTO wallet (id, address, key_ref, owner_kind, owner_id)
       VALUES ($1, $2, 'kms/test', 'MERCHANT', $3)`,
      [`wal_${id}`, shop.wallet.address.toLowerCase(), shop.merchantId],
    );
    await pg.query(
      `INSERT INTO operation (id, actor_scope, kind, subject_id, payload)
       VALUES ($1, $2, 'MERCHANT_PROVISION', $3, '{}')`,
      [shop.operationId, `merchant:${shop.merchantId}`, shop.merchantId],
    );
    await pg.query(
      `INSERT INTO operation_step (id, operation_id, step_index, name)
       VALUES ($1 || '_s1', $1, 1, 'whitelistMerchant'),
              ($1 || '_s2', $1, 2, 'setApprovalForAll')`,
      [shop.operationId],
    );
    return shop;
  }

  /** What the Worker records for a step, and the transaction the chain will mine. */
  async function submit(shop: Shop, index: 1 | 2, status: 0 | 1 = 1) {
    const account = shop.wallet.address;
    const [signer, nonce, to, data, event] =
      index === 1
        ? ([
            owner,
            ownerNonce++,
            marketplace,
            Marketplace.encodeFunctionData('addToWhitelist', [account]),
            Marketplace.encodeEventLog('AddressWhitelisted', [account]),
          ] as const)
        : ([
            shop.wallet,
            0,
            coupon,
            Coupon.encodeFunctionData('setApprovalForAll', [marketplace, true]),
            Coupon.encodeEventLog('ApprovalForAll', [
              account,
              marketplace,
              true,
            ]),
          ] as const);
    const raw = await signer.signTransaction({
      type: 0,
      chainId,
      nonce,
      gasPrice: 0,
      gasLimit: 100_000,
      to,
      data,
    });
    const from = signer.address.toLowerCase();
    await pg.query(
      `INSERT INTO signer (address, key_ref) VALUES ($1, 'kms/test')
       ON CONFLICT DO NOTHING`,
      [from],
    );
    await pg.query(
      `UPDATE operation_step
          SET raw_tx = $3, tx_hash = $4, signer_address = $5, nonce = $6,
              status = 'SUBMITTED', submitted_at = now()
        WHERE operation_id = $1 AND step_index = $2`,
      [
        shop.operationId,
        index,
        Buffer.from(raw.slice(2), 'hex'),
        keccak256(raw),
        from,
        nonce,
      ],
    );
    await pg.query(
      "UPDATE operation SET status = 'SUBMITTED' WHERE id = $1 AND status = 'PENDING'",
      [shop.operationId],
    );
    const tx: Tx = {
      hash: keccak256(raw),
      from,
      to,
      status,
      logs: status ? [{ address: to, ...event }] : [],
    };
    return tx;
  }

  /** step 1, step 2, operation, merchant, wallet */
  async function state(shop: Shop): Promise<string> {
    const { rows } = await pg.query(
      `SELECT concat_ws(' ', s1.status, s2.status, o.status, m.status, w.status) AS state,
              (m.activated_at IS NOT NULL) = (m.status = 'ACTIVE')
                AND (w.live_at IS NOT NULL) = (w.status = 'LIVE') AS consistent
         FROM operation o
         JOIN operation_step s1 ON s1.operation_id = o.id AND s1.step_index = 1
         JOIN operation_step s2 ON s2.operation_id = o.id AND s2.step_index = 2
         JOIN merchant m ON m.id = o.subject_id
         JOIN wallet w ON w.owner_id = m.id
        WHERE o.id = $1`,
      [shop.operationId],
    );
    expect(rows[0].consistent).toBe(true);
    return rows[0].state;
  }
  const active = 'FINALIZED FINALIZED FINALIZED ACTIVE LIVE';

  async function events(shop: Shop) {
    const { rows } = await pg.query(
      `SELECT event_name, orphaned_at IS NOT NULL AS orphaned,
              applied_at IS NOT NULL AS applied, finalized_at IS NOT NULL AS final
         FROM chain_event WHERE operation_id = $1 ORDER BY block_number, id`,
      [shop.operationId],
    );
    return rows;
  }
  async function history(shop: Shop) {
    const { rows } = await pg.query(
      'SELECT to_status FROM operation_event WHERE operation_id = $1 ORDER BY seq',
      [shop.operationId],
    );
    return rows.map((row) => row.to_status);
  }

  const mineEmpty = (count: number) => {
    for (let i = 0; i < count; i++) chain.mine();
  };

  /** Runs step 1 to FINALIZED. */
  async function whitelist(reader: ReaderService, shop: Shop) {
    chain.mine(await submit(shop, 1));
    mineEmpty(depth);
    await reader.pollOnce();
    expect(await state(shop)).toBe(
      'FINALIZED PENDING SUBMITTED PENDING REQUESTED',
    );
  }

  it.each(['Coupon', 'Marketplace'] as const)(
    'follows both contracts to ACTIVE when the cursor tracks %s',
    async (primary) => {
      const reader = startReader(primary);
      const shop = await onboard();
      const poll = async () => {
        await reader.pollOnce();
        return state(shop);
      };

      const first = await submit(shop, 1);
      expect(await poll()).toBe(
        'SUBMITTED PENDING SUBMITTED PENDING REQUESTED',
      );
      chain.mine(first);
      expect(await poll()).toBe(
        'CONFIRMED PENDING SUBMITTED PENDING REQUESTED',
      );
      mineEmpty(depth - 1);
      expect(await poll()).toBe(
        'CONFIRMED PENDING SUBMITTED PENDING REQUESTED',
      );
      chain.mine();
      expect(await poll()).toBe(
        'FINALIZED PENDING SUBMITTED PENDING REQUESTED',
      );

      const second = await submit(shop, 2);
      expect(await poll()).toBe(
        'FINALIZED SUBMITTED SUBMITTED PENDING REQUESTED',
      );
      chain.mine(second);
      expect(await poll()).toBe(
        'FINALIZED CONFIRMED CONFIRMED PENDING REQUESTED',
      );
      mineEmpty(depth - 1);
      expect(await poll()).toBe(
        'FINALIZED CONFIRMED CONFIRMED PENDING REQUESTED',
      );
      chain.mine();
      expect(await poll()).toBe(active);

      const snapshot = async () =>
        (
          await pg.query(
            `SELECT (SELECT json_agg(e ORDER BY e.id) FROM chain_event e) AS events,
                    (SELECT json_agg(m) FROM merchant m) AS merchants,
                    (SELECT json_agg(w) FROM wallet w) AS wallets,
                    (SELECT json_agg(h ORDER BY h.seq) FROM operation_event h) AS history`,
          )
        ).rows[0];
      const settled = await snapshot();
      expect(settled.events).toHaveLength(2);
      expect(settled.history.at(-1)).toMatchObject({
        to_status: 'FINALIZED',
        actor: 'SYSTEM',
        tx_hash: second.hash,
      });
      expect(await history(shop)).toEqual([
        'PENDING',
        'SUBMITTED',
        'CONFIRMED',
        'FINALIZED',
      ]);

      // Polling again, also from a restarted process, changes nothing and asks for no receipts.
      const receipts = chain.calls.eth_getTransactionReceipt;
      await reader.pollOnce();
      await startReader(primary).pollOnce();
      expect(await snapshot()).toEqual(settled);
      expect(chain.calls.eth_getTransactionReceipt).toBe(receipts);
    },
  );

  it('returns to ORPHANED on a reorg before finality and activates from the new block', async () => {
    const reader = startReader();
    const shop = await onboard();

    const first = await submit(shop, 1);
    let block = chain.mine(first);
    await reader.pollOnce();
    chain.fork(block);
    mineEmpty(1);
    await reader.pollOnce();
    expect(await state(shop)).toBe(
      'ORPHANED PENDING ORPHANED PENDING REQUESTED',
    );
    chain.mine(first);
    mineEmpty(depth);
    await reader.pollOnce();
    expect(await state(shop)).toBe(
      'FINALIZED PENDING SUBMITTED PENDING REQUESTED',
    );

    const second = await submit(shop, 2);
    block = chain.mine(second);
    await reader.pollOnce();
    chain.fork(block);
    mineEmpty(1);
    await reader.pollOnce();
    expect(await state(shop)).toBe(
      'FINALIZED ORPHANED ORPHANED PENDING REQUESTED',
    );
    mineEmpty(depth + 1);
    await reader.pollOnce();
    expect(await state(shop)).toBe(
      'FINALIZED ORPHANED ORPHANED PENDING REQUESTED',
    );
    chain.mine(second);
    await reader.pollOnce();
    expect(await state(shop)).toBe(
      'FINALIZED CONFIRMED CONFIRMED PENDING REQUESTED',
    );
    mineEmpty(depth);
    await reader.pollOnce();
    expect(await state(shop)).toBe(active);

    const orphaned = { orphaned: true, applied: false, final: false };
    const final = { orphaned: false, applied: true, final: true };
    expect(await events(shop)).toEqual([
      { event_name: 'AddressWhitelisted', ...orphaned },
      { event_name: 'AddressWhitelisted', ...final },
      { event_name: 'ApprovalForAll', ...orphaned },
      { event_name: 'ApprovalForAll', ...final },
    ]);
    expect(await history(shop)).toEqual([
      'PENDING',
      'SUBMITTED',
      'ORPHANED',
      'SUBMITTED',
      'CONFIRMED',
      'ORPHANED',
      'SUBMITTED',
      'CONFIRMED',
      'FINALIZED',
    ]);
  });

  it('keeps the merchant ACTIVE and stops for review on a reorg past finality', async () => {
    const reader = startReader();
    const shop = await onboard();
    await whitelist(reader, shop);
    const block = chain.mine(await submit(shop, 2));
    mineEmpty(depth);
    await reader.pollOnce();
    expect(await state(shop)).toBe(active);

    chain.fork(block);
    mineEmpty(depth + 1);
    await reader.pollOnce();
    chain.mine();
    expect(await reader.pollOnce()).toBe(0);
    expect(await state(shop)).toBe(active);
    const { rows } = await pg.query('SELECT outcome, note FROM reorg_log');
    expect(rows).toEqual([
      {
        outcome: 'MANUAL_REVIEW',
        note: 'finalized merchant provision state in the orphaned range',
      },
    ]);
  });

  it.each([1, 2] as const)(
    'fails the operation once a reverted step %s is final, and allows a new one',
    async (index) => {
      const reader = startReader();
      const shop = await onboard();
      if (index === 2) await whitelist(reader, shop);
      chain.mine(await submit(shop, index, 0));
      await reader.pollOnce();
      const others = index === 1 ? 'SUBMITTED PENDING' : 'FINALIZED SUBMITTED';
      expect(await state(shop)).toBe(`${others} SUBMITTED PENDING REQUESTED`);

      mineEmpty(depth);
      await reader.pollOnce();
      expect(await state(shop)).toBe(
        `${others.replace(
          'SUBMITTED',
          'CHAIN_REVERTED',
        )} CHAIN_REVERTED PENDING REQUESTED`,
      );
      const { rows } = await pg.query(
        'SELECT error_note FROM operation WHERE id = $1',
        [shop.operationId],
      );
      expect(rows[0].error_note).toBe(
        index === 1
          ? 'whitelistMerchant reverted on-chain'
          : 'setApprovalForAll reverted on-chain',
      );
      await pg.query(
        `INSERT INTO operation (id, actor_scope, kind, subject_id, payload)
         VALUES ($1 || '_retry', 'merchant:' || $2, 'MERCHANT_PROVISION', $2, '{}')`,
        [shop.operationId, shop.merchantId],
      );
    },
  );

  it('leaves a merchant with the wrong event unchanged without holding up the next one', async () => {
    const reader = startReader();
    const shops = [await onboard(), await onboard()].sort((a, b) =>
      a.operationId < b.operationId ? -1 : 1,
    );
    const [wrong, right] = shops;
    const bad = await submit(wrong, 1);
    bad.logs = [
      {
        address: marketplace,
        ...Marketplace.encodeEventLog('AddressWhitelisted', [stranger]),
      },
    ];
    chain.mine(bad, await submit(right, 1));
    mineEmpty(depth);
    await reader.pollOnce();
    chain.mine(await submit(right, 2));
    mineEmpty(depth);
    await reader.pollOnce();
    expect(await state(wrong)).toBe(
      'SUBMITTED PENDING SUBMITTED PENDING REQUESTED',
    );
    expect(await events(wrong)).toEqual([]);
    expect(await state(right)).toBe(active);
  });

  it('applies the rest of a group when the database rejects one merchant', async () => {
    const reader = startReader('Marketplace');
    const [taken, ...others] = await Promise.all([1, 2, 3].map(onboard));
    const claimed = await submit(taken, 1);
    chain.mine(claimed);
    // Another operation already owns this merchant's event.
    const holder = await onboard();
    await pg.query('UPDATE operation_step SET status = $2 WHERE tx_hash = $1', [
      claimed.hash,
      'PENDING',
    ]);
    await reader.pollOnce();
    await pg.query(
      'UPDATE chain_event SET operation_id = $2 WHERE tx_hash = $1',
      [claimed.hash, holder.operationId],
    );
    await pg.query('UPDATE operation_step SET status = $2 WHERE tx_hash = $1', [
      claimed.hash,
      'SUBMITTED',
    ]);
    const txs: Tx[] = [];
    for (const shop of others) txs.push(await submit(shop, 1));
    chain.mine(...txs);
    mineEmpty(depth);
    await reader.pollOnce();
    expect(await state(taken)).toBe(
      'SUBMITTED PENDING SUBMITTED PENDING REQUESTED',
    );
    for (const shop of others)
      expect(await state(shop)).toBe(
        'FINALIZED PENDING SUBMITTED PENDING REQUESTED',
      );
  });

  it('refuses a Marketplace that uses another Coupon contract', async () => {
    const reader = startReader();
    const shop = await onboard();
    chain.linkedCoupon = stranger;
    chain.mine(await submit(shop, 1));
    await expect(reader.pollOnce()).rejects.toThrow('does not link');
    expect(await state(shop)).toBe(
      'SUBMITTED PENDING SUBMITTED PENDING REQUESTED',
    );
  });

  it('activates 50 merchants in one poll cycle, projecting them in under 500 ms', async () => {
    const reader = startReader();
    const shops = await Promise.all(Array.from({ length: 50 }, onboard));
    const submitAll = async (index: 1 | 2) => {
      const txs: Tx[] = [];
      for (const shop of shops) txs.push(await submit(shop, index));
      return txs;
    };
    chain.mine(...(await submitAll(1)));
    mineEmpty(depth);
    await reader.pollOnce();
    chain.mine(...(await submitAll(2)));
    mineEmpty(depth);

    const project = projector.projectMerchantProvisions;
    let elapsed = 0;
    const spy = jest
      .spyOn(projector, 'projectMerchantProvisions')
      .mockImplementation(async (...args) => {
        const startedAt = performance.now();
        const result = await project(...args);
        elapsed = performance.now() - startedAt;
        return result;
      });
    await reader.pollOnce();
    spy.mockRestore();
    process.stdout.write(`50 activations in ${elapsed.toFixed(0)} ms\n`);

    expect(await Promise.all(shops.map(state))).toEqual(
      shops.map(() => active),
    );
    expect(elapsed).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(500);
    const receipts = chain.calls.eth_getTransactionReceipt;
    await reader.pollOnce();
    expect(chain.calls.eth_getTransactionReceipt).toBe(receipts);
  }, 30_000);
});
