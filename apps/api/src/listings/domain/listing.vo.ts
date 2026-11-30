export interface Listing {
  readonly listingId: string;
  readonly seller: string;
  readonly typeId: string;
  readonly amount: string;
  readonly pricePerUnit: string;
  readonly paymentToken: string;
  readonly active: boolean;
  readonly listedAt: number;
}
