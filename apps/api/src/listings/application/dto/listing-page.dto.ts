import { Listing } from '../../domain/listing.vo';

export interface ListingPage {
  readonly items: readonly Listing[];
  readonly total: number;
  readonly indexedBlock: number;
}
