import { Listing } from '../../domain/listing.vo';

export class ListingResponseDto {
  listingId: string;
  seller: string;
  typeId: string;
  amount: string;
  pricePerUnit: string;
  paymentToken: string;
  active: boolean;
  listedAt: number;

  static fromDomain(listing: Listing): ListingResponseDto {
    const dto = new ListingResponseDto();
    dto.listingId = listing.listingId;
    dto.seller = listing.seller;
    dto.typeId = listing.typeId;
    dto.amount = listing.amount;
    dto.pricePerUnit = listing.pricePerUnit;
    dto.paymentToken = listing.paymentToken;
    dto.active = listing.active;
    dto.listedAt = listing.listedAt;
    return dto;
  }
}
