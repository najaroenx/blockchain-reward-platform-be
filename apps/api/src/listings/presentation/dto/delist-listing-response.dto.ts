/** Shape only, from the FEAT-09 (Delist) dev pack's `DelistAccepted` schema. */
export class DelistListingResponseDto {
  listingId: string;
  status: string;
  operationId: string;
  stepCount: number;
}
