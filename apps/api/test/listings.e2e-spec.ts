import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import {
  MarketplaceListingProjectionEntity,
  MarketplaceProjectionCheckpointEntity,
} from '@app/database';
import { AppModule } from './../src/app.module';

const CHAIN = '424242';
const OTHER_CHAIN = '424243';
const MARKET_SEEDED = '0x' + 'a'.repeat(40);
const MARKET_UNSEEDED = '0x' + 'b'.repeat(40);
const SELLER = '0x' + 'c'.repeat(40);
const PAYMENT_TOKEN = '0x' + 'd'.repeat(40);
const MAX_UINT256 = ((1n << 256n) - 1n).toString();

function listingsUrl(market: string): string {
  return `/api/v1/marketplaces/${CHAIN}/${market}/listings`;
}

describe('Listings (e2e)', () => {
  let app: INestApplication;
  let dataSource: DataSource;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    await app.listen(0, '127.0.0.1');
    dataSource = app.get(DataSource);

    await dataSource.getRepository(MarketplaceProjectionCheckpointEntity).save({
      chainId: CHAIN,
      marketplaceAddress: MARKET_SEEDED,
      indexedBlock: '42',
    });

    await dataSource.getRepository(MarketplaceListingProjectionEntity).save([
      {
        chainId: CHAIN,
        marketplaceAddress: MARKET_SEEDED,
        listingId: '1',
        seller: SELLER,
        typeId: '1',
        amount: '5',
        pricePerUnit: '1',
        paymentToken: PAYMENT_TOKEN,
        active: true,
        listedAt: '1700000001',
        couponExpiresAt: MAX_UINT256,
      },
      {
        chainId: CHAIN,
        marketplaceAddress: MARKET_SEEDED,
        listingId: '2',
        seller: SELLER,
        typeId: '1',
        amount: '5',
        pricePerUnit: '1',
        paymentToken: PAYMENT_TOKEN,
        active: false,
        listedAt: '1700000002',
        couponExpiresAt: MAX_UINT256,
      },
      {
        chainId: CHAIN,
        marketplaceAddress: MARKET_SEEDED,
        listingId: '3',
        seller: SELLER,
        typeId: MAX_UINT256,
        amount: '5',
        pricePerUnit: MAX_UINT256,
        paymentToken: PAYMENT_TOKEN,
        active: true,
        listedAt: '1700000003',
        couponExpiresAt: MAX_UINT256,
      },
      ...[
        { listingId: '4', couponExpiresAt: null },
        { listingId: '5', couponExpiresAt: '1' },
        { listingId: '6', couponExpiresAt: MAX_UINT256, chainId: OTHER_CHAIN },
        {
          listingId: '7',
          couponExpiresAt: MAX_UINT256,
          marketplaceAddress: MARKET_UNSEEDED,
        },
      ].map((row) => ({
        chainId: CHAIN,
        marketplaceAddress: MARKET_SEEDED,
        seller: SELLER,
        typeId: '1',
        amount: '5',
        pricePerUnit: '1',
        paymentToken: PAYMENT_TOKEN,
        active: true,
        listedAt: '1700000004',
        ...row,
      })),
    ]);
  });

  afterAll(async () => {
    await dataSource.getRepository(MarketplaceListingProjectionEntity).delete([
      { chainId: CHAIN, marketplaceAddress: MARKET_SEEDED },
      { chainId: OTHER_CHAIN, marketplaceAddress: MARKET_SEEDED },
      { chainId: CHAIN, marketplaceAddress: MARKET_UNSEEDED },
    ]);
    await dataSource
      .getRepository(MarketplaceProjectionCheckpointEntity)
      .delete({ chainId: CHAIN, marketplaceAddress: MARKET_SEEDED });
    await app.close();
  });

  it('reports projection_unavailable (503) for a marketplace with no checkpoint', async () => {
    const response = await request(app.getHttpServer()).get(
      listingsUrl(MARKET_UNSEEDED),
    );

    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe('projection_unavailable');
  });

  it('scopes, filters and paginates active listings without losing uint256 precision', async () => {
    const first = await request(app.getHttpServer())
      .get(listingsUrl(MARKET_SEEDED))
      .query({ limit: 1 });

    expect(first.status).toBe(200);
    expect(first.body.total).toBe(2);
    expect(first.body.indexedBlock).toBe(42);
    expect(
      first.body.items.map((item: { listingId: string }) => item.listingId),
    ).toEqual(['3']);
    expect(first.body.items[0].pricePerUnit).toBe(MAX_UINT256);
    expect(first.body.items[0].typeId).toBe(MAX_UINT256);

    const second = await request(app.getHttpServer())
      .get(listingsUrl(MARKET_SEEDED))
      .query({ limit: 1, offset: 1 });

    expect(
      second.body.items.map((item: { listingId: string }) => item.listingId),
    ).toEqual(['1']);
  });

  it('distinguishes a missing listing (404) from an inactive one (200)', async () => {
    const missing = await request(app.getHttpServer()).get(
      `${listingsUrl(MARKET_SEEDED)}/999`,
    );
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('listing_not_found');

    const inactive = await request(app.getHttpServer()).get(
      `${listingsUrl(MARKET_SEEDED)}/2`,
    );
    expect(inactive.status).toBe(200);
    expect(inactive.body.listing.active).toBe(false);
    expect(inactive.body.indexedBlock).toBe(42);
  });

  it.each(['4', '5'])(
    'keeps listing %s available as an inactive detail when its expiry is unknown or passed',
    async (listingId) => {
      const response = await request(app.getHttpServer())
        .get(`${listingsUrl(MARKET_SEEDED)}/${listingId}`)
        .expect(200);
      expect(response.body.listing.active).toBe(false);
    },
  );

  it('expires a listing after its expiry second without changing the projection', async () => {
    const expiry = 1_800_000_000;
    const identity = {
      chainId: CHAIN,
      marketplaceAddress: MARKET_SEEDED,
      listingId: '8',
    };
    const repository = dataSource.getRepository(
      MarketplaceListingProjectionEntity,
    );
    await repository.insert({
      ...identity,
      seller: SELLER,
      typeId: '2',
      amount: '5',
      pricePerUnit: '1',
      paymentToken: PAYMENT_TOKEN,
      active: true,
      listedAt: '1700000004',
      couponExpiresAt: String(expiry),
    });
    const clock = jest.spyOn(Date, 'now').mockReturnValue(expiry * 1000 + 999);
    const url = listingsUrl(MARKET_SEEDED);
    try {
      const atExpiry = await request(app.getHttpServer())
        .get(url)
        .query({ limit: 1 })
        .expect(200);
      expect(atExpiry.body.total).toBe(3);
      expect(atExpiry.body.items[0].listingId).toBe('8');
      const activeDetail = await request(app.getHttpServer())
        .get(`${url}/8`)
        .expect(200);
      expect(activeDetail.body.listing.active).toBe(true);

      clock.mockReturnValue((expiry + 1) * 1000);
      const reads = await Promise.all(
        Array.from({ length: 20 }, () =>
          request(app.getHttpServer()).get(url).query({ limit: 1 }).expect(200),
        ),
      );
      for (const response of reads) {
        expect(response.body.total).toBe(2);
        expect(response.body.items[0].listingId).toBe('3');
      }
      const emptyPage = await request(app.getHttpServer())
        .get(url)
        .query({ offset: 2 })
        .expect(200);
      expect(emptyPage.body).toMatchObject({ items: [], total: 2 });
      const expiredDetail = await request(app.getHttpServer())
        .get(`${url}/8`)
        .expect(200);
      expect(expiredDetail.body.listing.active).toBe(false);
      const stored = await repository.findOneByOrFail(identity);
      expect(stored).toMatchObject({
        active: true,
        couponExpiresAt: String(expiry),
      });
    } finally {
      clock.mockRestore();
      await repository.delete(identity);
    }
  });

  it.each(['-1', (1n << 256n).toString()])(
    'rejects %s as a projected expiry outside uint256',
    async (couponExpiresAt) => {
      const repository = dataSource.getRepository(
        MarketplaceListingProjectionEntity,
      );
      await expect(
        repository.update(
          {
            chainId: CHAIN,
            marketplaceAddress: MARKET_SEEDED,
            listingId: '3',
          },
          { couponExpiresAt },
        ),
      ).rejects.toMatchObject({
        driverError: {
          code: '23514',
          constraint: 'ck_marketplace_listing_coupon_expiry',
        },
      });
    },
  );

  it('treats the marketplace address as case-insensitive', async () => {
    const response = await request(app.getHttpServer()).get(
      listingsUrl(MARKET_SEEDED.toUpperCase().replace('0X', '0x')),
    );

    expect(response.status).toBe(200);
    expect(response.body.total).toBe(2);
  });

  it('exposes indexedBlock as the projection checkpoint, not a listing count', async () => {
    const response = await request(app.getHttpServer()).get(
      listingsUrl(MARKET_SEEDED),
    );
    expect(response.body.indexedBlock).toBe(42);
    expect(response.body.total).not.toBe(response.body.indexedBlock);
  });

  describe('input validation (400)', () => {
    it.each([
      ['limit=0', { limit: 0 }],
      ['limit=101', { limit: 101 }],
      ['offset=-1', { offset: -1 }],
    ])('rejects %s on the list endpoint', async (_name, query) => {
      const response = await request(app.getHttpServer())
        .get(listingsUrl(MARKET_SEEDED))
        .query(query);
      expect(response.status).toBe(400);
    });

    it('rejects a non-canonical chain id (leading zero)', async () => {
      const response = await request(app.getHttpServer()).get(
        `/api/v1/marketplaces/0424242/${MARKET_SEEDED}/listings`,
      );
      expect(response.status).toBe(400);
    });

    it('rejects a zero chain id', async () => {
      const response = await request(app.getHttpServer()).get(
        `/api/v1/marketplaces/0/${MARKET_SEEDED}/listings`,
      );
      expect(response.status).toBe(400);
    });

    it('rejects a malformed marketplace address', async () => {
      const response = await request(app.getHttpServer()).get(
        `/api/v1/marketplaces/${CHAIN}/not-an-address/listings`,
      );
      expect(response.status).toBe(400);
    });

    it.each([['-1'], ['01'], [(1n << 256n).toString()]])(
      'rejects a non-canonical listing id %s',
      async (listingId) => {
        const response = await request(app.getHttpServer()).get(
          `${listingsUrl(MARKET_SEEDED)}/${listingId}`,
        );
        expect(response.status).toBe(400);
      },
    );
  });
});
