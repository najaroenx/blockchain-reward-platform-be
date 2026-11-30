import { Listing } from '../domain/listing.vo';
import { Marketplace } from '../domain/marketplace.vo';
import { ListingPage } from './dto/listing-page.dto';
import { ListingNotFoundException } from './exceptions/listing-not-found.exception';
import { ProjectionUnavailableException } from './exceptions/projection-unavailable.exception';
import { ListingReaderPort } from './ports/listing-reader.port';

/**
 * Plain class, no Nest/TypeORM — ported from legacy-python's Catalog use case.
 * Wiring (which ListingReaderPort implementation to inject) is the module's job.
 */
export class CatalogUseCase {
  constructor(private readonly listings: ListingReaderPort) {}

  async active(
    marketplace: Marketplace,
    limit: number,
    offset: number,
  ): Promise<ListingPage> {
    const indexedBlock = await this.checkpointOrThrow(marketplace);
    const { items, total } = await this.listings.activeListings(
      marketplace,
      limit,
      offset,
    );
    return { items, total, indexedBlock };
  }

  async get(
    marketplace: Marketplace,
    listingId: string,
  ): Promise<{ listing: Listing; indexedBlock: number }> {
    const indexedBlock = await this.checkpointOrThrow(marketplace);
    const listing = await this.listings.find(marketplace, listingId);
    if (!listing) {
      throw new ListingNotFoundException();
    }
    return { listing, indexedBlock };
  }

  private async checkpointOrThrow(marketplace: Marketplace): Promise<number> {
    const block = await this.listings.checkpoint(marketplace);
    if (block === null) {
      throw new ProjectionUnavailableException();
    }
    return block;
  }
}
