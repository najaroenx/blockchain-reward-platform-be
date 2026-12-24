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

export enum ListingSellerKind {
  MERCHANT = 'MERCHANT',
  CUSTOMER = 'CUSTOMER',
}

export enum ListingStatus {
  PENDING = 'PENDING',
  ACTIVE = 'ACTIVE',
  SOLD = 'SOLD',
  DELISTED = 'DELISTED',
  FAILED = 'FAILED',
}

/**
 * Seller primary sale settles in THB (escrowed in Vault); Marketer / reseller
 * secondary sale can settle in a deployed Point ERC-20 token (`pointTypeId`).
 */
export enum ListingPaymentKind {
  THB = 'THB',
  POINT = 'POINT',
}

export enum ListingStepName {
  SET_APPROVAL_FOR_ALL = 'setApprovalForAll',
  LIST_COUPON = 'listCoupon',
  DELIST_COUPON = 'delistCoupon',
}

/**
 * Verified on-chain steps for `LISTING_CREATE` against `Coupon` + `MarketplaceUpgradeable`:
 * ERC-1155 `setApprovalForAll` followed by `listCoupon(typeId, amount, pricePerUnit, paymentToken)`.
 */
export const LISTING_CREATE_STEPS = [
  ListingStepName.SET_APPROVAL_FOR_ALL,
  ListingStepName.LIST_COUPON,
] as const;

/**
 * Verified on-chain step for `LISTING_DELETE` against `Marketplace`:
 * `delistCoupon(uint256 listingId)` deactivates the listing and returns unsold
 * ERC-1155 coupons to the seller in a single atomic transaction.
 */
export const LISTING_DELIST_STEPS = [ListingStepName.DELIST_COUPON] as const;

export type DelistActorScopeKind = 'merchant' | 'customer' | 'admin';

export function delistActorScope(
  kind: DelistActorScopeKind,
  id: string,
): string {
  return `${kind}:${id}`;
}

export const LISTING_MIN_QUANTITY = 1;
export const LISTING_MAX_QUANTITY = 500;

const MAX_UINT256 = (1n << 256n) - 1n;
const POSITIVE_UINT256_PATTERN = /^[1-9][0-9]{0,77}$/;

export interface ListingCreate {
  readonly listingId: string;
  readonly sellerKind: ListingSellerKind;
  readonly sellerId: string;
  readonly couponTypeId: string;
  readonly unitPrice: string;
  readonly quantity: number;
  readonly totalPrice: string;
  readonly paymentKind: ListingPaymentKind;
  readonly pointTypeId: string | null;
  readonly status: ListingStatus.PENDING;
  readonly createdAt: Date;
}

/** Matches `ck_listing_quantity_range CHECK (quantity BETWEEN 1 AND 500)`. */
export function isValidListingQuantity(quantity: number): boolean {
  return (
    Number.isInteger(quantity) &&
    quantity >= LISTING_MIN_QUANTITY &&
    quantity <= LISTING_MAX_QUANTITY
  );
}

/** Matches PostgreSQL's `f_is_uint256(value, true)` (`ck_listing_unit_price_uint256`). */
export function isPositiveUint256(value: string): boolean {
  if (!POSITIVE_UINT256_PATTERN.test(value)) {
    return false;
  }
  return BigInt(value) <= MAX_UINT256;
}

export function calculateListingTotalPrice(
  unitPrice: string,
  quantity: number,
): string {
  return (BigInt(unitPrice) * BigInt(quantity)).toString();
}
