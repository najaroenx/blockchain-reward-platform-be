import { IsNumberString, MaxLength } from 'class-validator';

/**
 * Shape only, from the FEAT-10 (Buy Coupon) dev pack's `BuyRequest` schema
 * — not wired to a real use-case yet (see buy-listing.controller.ts).
 */
export class BuyListingRequestDto {
  @IsNumberString()
  @MaxLength(78)
  expectedTotalPrice: string;
}
