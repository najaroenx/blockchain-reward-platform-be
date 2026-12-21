import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Contract, ContractFactory, JsonRpcProvider } from 'ethers';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { FinalityService } from '../../indexer/src/finality/finality.service';
import { ChainReader } from '../../indexer/src/reader/chain-reader';
import { IndexerLease } from '../../indexer/src/reader/lease';
import { ReaderService } from '../../indexer/src/reader/reader.service';
import { indexerSettings } from '../../indexer/src/reader/settings';
import { AppModule } from '../src/app.module';

const rpcUrl = process.env.TEST_MARKETPLACE_RPC_URL;
const artifacts = process.env.TEST_MARKETPLACE_ARTIFACTS;
const chainSuite = rpcUrl || artifacts ? describe : describe.skip;

chainSuite('Marketplace catalog on Hardhat and PostgreSQL', () => {
  it('publishes canonical listings with their contract expiry and retries failed projection', async () => {
    if (!rpcUrl || !artifacts)
      throw new Error('Set both Marketplace test variables');
    const localUrl = new URL(rpcUrl);
    if (localUrl.protocol !== 'http:' || localUrl.hostname !== '127.0.0.1') {
      throw new Error('Use a disposable Hardhat node on IPv4 loopback');
    }
    const provider = new JsonRpcProvider(rpcUrl);
    let app: INestApplication;
    const leases: IndexerLease[] = [];
    try {
      await provider.send('hardhat_metadata', []);
      const chainId = (await provider.getNetwork()).chainId.toString();
      const api = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      app = api.createNestApplication({ logger: false });
      await app.listen(0, '127.0.0.1');
      const db = app.get(DataSource);
      const [{ fresh }] = await db.query(
        'SELECT NOT EXISTS (SELECT 1 FROM indexer_cursor) AS fresh',
      );
      if (!fresh) throw new Error('Run against a fresh migrated test database');

      const owner = await provider.getSigner(0);
      const seller = await provider.getSigner(1);
      const deploy = async (name: string, args: readonly unknown[]) => {
        const artifact = JSON.parse(
          readFileSync(
            join(artifacts, 'contracts', name + '.sol', name + '.json'),
            'utf8',
          ),
        );
        const deployment = await new ContractFactory(
          artifact.abi,
          artifact.bytecode,
          owner,
        ).deploy(...args);
        const receipt = await deployment.deploymentTransaction().wait();
        const contract = new Contract(
          await deployment.getAddress(),
          artifact.abi,
          owner,
        );
        return { contract, receipt };
      };

      const { contract: thb } = await deploy('THB', ['Thai Baht', 'THB', 18]);
      const { contract: coupon } = await deploy('Coupon', [
        'Local Coupon',
        'LOCAL',
      ]);
      const { contract: vault } = await deploy('Vault', [
        await thb.getAddress(),
      ]);
      const { contract: marketplace, receipt: anchor } = await deploy(
        'Marketplace',
        [
          await thb.getAddress(),
          await coupon.getAddress(),
          await vault.getAddress(),
        ],
      );
      const marketAddress = await marketplace.getAddress();
      const couponAddress = await coupon.getAddress();
      await (await marketplace.addToWhitelist(seller.address)).wait();
      const { timestamp: starts } = await provider.getBlock('latest');
      const expiry = starts + 3600;
      await (
        await coupon.createCouponType('Expiring Coupon', starts, expiry)
      ).wait();
      const typeId = '1';
      await (
        await coupon.mint(seller.address, typeId, 2, ['local-a', 'local-b'])
      ).wait();
      await (
        await (coupon.connect(seller) as Contract).setApprovalForAll(
          marketAddress,
          true,
        )
      ).wait();
      const sellerMarket = marketplace.connect(seller) as Contract;
      const listed = await (
        await sellerMarket.listCoupon(typeId, 2, 10, await thb.getAddress())
      ).wait();
      const [event] = listed.logs
        .map((log: { topics: string[]; data: string }) =>
          marketplace.interface.parseLog(log),
        )
        .filter((parsed) => parsed?.name === 'CouponListed');
      const listingId = event.args.listingId.toString();

      function reader(expectedCoupon: string) {
        const settings = indexerSettings({
          DATABASE_URL: process.env.DATABASE_URL,
          RPC_URL: rpcUrl,
          CHAIN_ID: chainId,
          INDEXER_CONTRACT_ADDRESS: marketAddress,
          INDEXER_CONTRACT_ABI: 'Marketplace',
          INDEXER_MARKETPLACE_COUPON_ADDRESS: expectedCoupon,
          INDEXER_START_BLOCK: String(anchor.blockNumber),
          INDEXER_START_BLOCK_HASH: anchor.blockHash,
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

      const catalog = `/api/v1/marketplaces/${chainId}/${marketAddress}/listings`;
      const goodReader = reader(couponAddress);
      await goodReader.pollOnce();
      await request(app.getHttpServer()).get(catalog).expect(503);

      const [{ depth }] = await db.query(
        'SELECT f_finality_depth(now()) AS depth',
      );
      async function confirmBlocks() {
        for (let block = 0; block < depth; block++) {
          await provider.send('evm_mine', []);
        }
      }
      await confirmBlocks();
      await expect(reader(await thb.getAddress()).pollOnce()).rejects.toThrow(
        'Marketplace does not link to the configured Coupon',
      );
      await request(app.getHttpServer()).get(catalog).expect(503);
      await goodReader.pollOnce();
      await goodReader.pollOnce();

      const clock = jest
        .spyOn(Date, 'now')
        .mockReturnValue(expiry * 1000 + 999);
      try {
        const live = await request(app.getHttpServer())
          .get(catalog)
          .expect(200);
        expect(live.body.total).toBe(1);
        expect(live.body.items[0]).toMatchObject({
          listingId,
          active: true,
          amount: '2',
        });
        clock.mockReturnValue((expiry + 1) * 1000);
        const expired = await request(app.getHttpServer())
          .get(catalog)
          .expect(200);
        expect(expired.body.items).toEqual([]);
        const detail = await request(app.getHttpServer())
          .get(catalog + '/' + listingId)
          .expect(200);
        expect(detail.body.listing.active).toBe(false);
      } finally {
        clock.mockRestore();
      }

      const priceUpdate = await (
        await sellerMarket.updatePrice(listingId, 15)
      ).wait();
      await goodReader.pollOnce();
      const checkpoint = await db.query(
        'SELECT indexed_block FROM marketplace_projection_checkpoint WHERE chain_id = $1 AND marketplace_address = $2',
        [chainId, marketAddress.toLowerCase()],
      );
      expect(Number(checkpoint[0].indexed_block)).toBeLessThan(
        priceUpdate.blockNumber,
      );
      await confirmBlocks();
      await goodReader.pollOnce();
      const projected = await db.query(
        `SELECT active, price_per_unit, coupon_expires_at
           FROM marketplace_listing_projection WHERE chain_id = $1 AND marketplace_address = $2`,
        [chainId, marketAddress.toLowerCase()],
      );
      expect(projected).toEqual([
        {
          active: true,
          price_per_unit: '15',
          coupon_expires_at: String(expiry),
        },
      ]);
      await (await sellerMarket.delistCoupon(listingId)).wait();
      await confirmBlocks();
      await goodReader.pollOnce();
      const [delisted] = await db.query(
        `SELECT active, coupon_expires_at FROM marketplace_listing_projection
          WHERE chain_id = $1 AND marketplace_address = $2 AND listing_id = $3`,
        [chainId, marketAddress.toLowerCase(), listingId],
      );
      expect(delisted).toEqual({
        active: false,
        coupon_expires_at: String(expiry),
      });

      const [{ reason }] = await db.query(
        'SELECT f_reorg_review_reason($1, 1, $2) AS reason',
        [listed.blockNumber, depth],
      );
      expect(reason).toBe(
        'fork crosses the finalized Marketplace catalog checkpoint',
      );
    } finally {
      await Promise.all(leases.map((lease) => lease.onApplicationShutdown()));
      await app?.close();
      provider.destroy();
    }
  }, 60_000);
});
