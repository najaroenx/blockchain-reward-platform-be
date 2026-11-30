import { Listing } from '../../domain/listing.vo';
import { ListingResponseDto } from './listing-response.dto';

export class DetailResponseDto {
  listing: ListingResponseDto;
  indexedBlock: number;
}

export function toDetailResponse(
  listing: Listing,
  indexedBlock: number,
): DetailResponseDto {
  const dto = new DetailResponseDto();
  dto.listing = ListingResponseDto.fromDomain(listing);
  dto.indexedBlock = indexedBlock;
  return dto;
}
