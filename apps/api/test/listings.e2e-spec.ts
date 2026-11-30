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
    await app.init();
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
      },
    ]);
  });

  afterAll(async () => {
    await dataSource
      .getRepository(MarketplaceListingProjectionEntity)
      .delete({ chainId: CHAIN, marketplaceAddress: MARKET_SEEDED });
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
