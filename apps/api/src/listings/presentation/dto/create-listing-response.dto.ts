/** Shape only, from the FEAT-08 dev pack's `ListingAccepted` schema. */
export class CreateListingResponseDto {
  listingId: string;
  couponTypeId: string;
  unitPrice: string;
  quantity: number;
  totalPrice: string;
  status: string;
  operationId: string;
  stepCount: number;
}
