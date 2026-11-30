import { Listing } from '../../domain/listing.vo';
import { ListingResponseDto } from './listing-response.dto';

export class PageResponseDto {
  items: ListingResponseDto[];
  total: number;
  limit: number;
  offset: number;
  /** Projection checkpoint, not a live chain read. */
  indexedBlock: number;
}

export function toPageResponse(
  items: readonly Listing[],
  total: number,
  limit: number,
  offset: number,
  indexedBlock: number,
): PageResponseDto {
  const dto = new PageResponseDto();
  dto.items = items.map(ListingResponseDto.fromDomain);
  dto.total = total;
  dto.limit = limit;
  dto.offset = offset;
  dto.indexedBlock = indexedBlock;
  return dto;
}
