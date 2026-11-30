import { CatalogUseCase } from './catalog.use-case';
import { ListingNotFoundException } from './exceptions/listing-not-found.exception';
import { ProjectionUnavailableException } from './exceptions/projection-unavailable.exception';
import {
  ActiveListingsResult,
  ListingReaderPort,
} from './ports/listing-reader.port';
import { Listing } from '../domain/listing.vo';
import { Marketplace } from '../domain/marketplace.vo';

const MARKETPLACE: Marketplace = {
  chainId: '1337',
  address: '0x' + 'a'.repeat(40),
};

const LISTING: Listing = {
  listingId: '1',
  seller: '0x' + 'c'.repeat(40),
  typeId: '1',
  amount: '5',
  pricePerUnit: '1',
  paymentToken: '0x' + 'd'.repeat(40),
  active: true,
  listedAt: 1700000001,
};

class FakeListingReader implements ListingReaderPort {
  checkpointBlock: number | null = null;
  listing: Listing | null = null;
  page: ActiveListingsResult = { items: [], total: 0 };

  async checkpoint(): Promise<number | null> {
    return this.checkpointBlock;
  }

  async activeListings(): Promise<ActiveListingsResult> {
    return this.page;
  }

  async find(): Promise<Listing | null> {
    return this.listing;
  }
}

describe('CatalogUseCase', () => {
  it('throws ProjectionUnavailableException when there is no checkpoint for active()', async () => {
    const reader = new FakeListingReader();
    const catalog = new CatalogUseCase(reader);

    await expect(catalog.active(MARKETPLACE, 25, 0)).rejects.toBeInstanceOf(
      ProjectionUnavailableException,
    );
  });

  it('throws ProjectionUnavailableException when there is no checkpoint for get()', async () => {
    const reader = new FakeListingReader();
    const catalog = new CatalogUseCase(reader);

    await expect(catalog.get(MARKETPLACE, '1')).rejects.toBeInstanceOf(
      ProjectionUnavailableException,
    );
  });

  it('returns the page with the checkpoint block once indexed', async () => {
    const reader = new FakeListingReader();
    reader.checkpointBlock = 42;
    reader.page = { items: [LISTING], total: 1 };
    const catalog = new CatalogUseCase(reader);

    const page = await catalog.active(MARKETPLACE, 25, 0);

    expect(page).toEqual({ items: [LISTING], total: 1, indexedBlock: 42 });
  });

  it('throws ListingNotFoundException when the listing does not exist', async () => {
    const reader = new FakeListingReader();
    reader.checkpointBlock = 42;
    reader.listing = null;
    const catalog = new CatalogUseCase(reader);

    await expect(catalog.get(MARKETPLACE, '999')).rejects.toBeInstanceOf(
      ListingNotFoundException,
    );
  });

  it('returns an inactive listing by id alongside the checkpoint block', async () => {
    const reader = new FakeListingReader();
    reader.checkpointBlock = 42;
    reader.listing = { ...LISTING, active: false };
    const catalog = new CatalogUseCase(reader);

    const result = await catalog.get(MARKETPLACE, '1');

    expect(result.indexedBlock).toBe(42);
    expect(result.listing.active).toBe(false);
  });
});
