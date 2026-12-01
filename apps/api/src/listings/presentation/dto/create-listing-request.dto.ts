import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsNumberString,
  IsString,
  MaxLength,
} from 'class-validator';

/**
 * Shape only, from the FEAT-08 (List on Marketplace) dev pack's
 * `CreateListingRequest` schema — not wired to a real use-case yet (see
 * create-listing.controller.ts).
 */
export class CreateListingRequestDto {
  @IsString()
  @MaxLength(64)
  couponTypeId: string;

  @IsNumberString()
  @MaxLength(78)
  unitPrice: string;

  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @ArrayUnique()
  @IsString({ each: true })
  couponCodeIds: string[];
}
