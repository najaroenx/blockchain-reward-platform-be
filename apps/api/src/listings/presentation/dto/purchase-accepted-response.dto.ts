/** Shape only, from the FEAT-10 dev pack's `PurchaseAccepted` schema. */
export class PurchaseAcceptedResponseDto {
  purchaseId: string;
  listingId: string;
  totalPrice: string;
  feeBps: number;
  feeAmount: string;
  netToSeller: string;
  status: string;
  operationId: string;
  stepCount: number;
}
