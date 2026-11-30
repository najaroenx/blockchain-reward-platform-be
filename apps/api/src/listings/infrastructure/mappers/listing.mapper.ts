import { MarketplaceListingProjectionEntity } from '@app/database';
import { Listing } from '../../domain/listing.vo';

export function toDomainListing(
  row: MarketplaceListingProjectionEntity,
): Listing {
  return {
    listingId: row.listingId,
    seller: row.seller,
    typeId: row.typeId,
    amount: row.amount,
    pricePerUnit: row.pricePerUnit,
    paymentToken: row.paymentToken,
    active: row.active,
    listedAt: Number(row.listedAt),
  };
}
