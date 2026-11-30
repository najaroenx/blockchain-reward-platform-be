import { Listing } from '../../domain/listing.vo';
import { Marketplace } from '../../domain/marketplace.vo';

export interface ActiveListingsResult {
  readonly items: readonly Listing[];
  readonly total: number;
}

export interface ListingReaderPort {
  checkpoint(marketplace: Marketplace): Promise<number | null>;

  activeListings(
    marketplace: Marketplace,
    limit: number,
    offset: number,
  ): Promise<ActiveListingsResult>;

  find(marketplace: Marketplace, listingId: string): Promise<Listing | null>;
}
