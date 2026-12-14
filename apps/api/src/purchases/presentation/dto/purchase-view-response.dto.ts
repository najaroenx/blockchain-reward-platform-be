/** Shape only, from the FEAT-10 dev pack's `PurchaseView` schema. */
export class PurchaseViewResponseDto {
  purchaseId: string;
  listingId: string;
  buyerKind: 'MERCHANT' | 'CUSTOMER';
  buyerId: string;
  sellerKind: 'MERCHANT' | 'CUSTOMER';
  sellerId: string;
  unitPrice: string;
  quantity: number;
  totalPrice: string;
  feeBps: number;
  feeAmount: string;
  netToSeller: string;
  status: string;
  createdAt: string;
  settledAt: string | null;
  /** Only populated for the buyer, and only once status is SETTLED. */
  couponCodeIds?: string[];
}
