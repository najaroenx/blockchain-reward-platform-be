import {
  calculateListingTotalPrice,
  delistActorScope,
  isPositiveUint256,
  isValidListingQuantity,
  LISTING_DELIST_STEPS,
} from './listing.vo';

describe('listing.vo', () => {
  describe('isValidListingQuantity', () => {
    it('accepts whole numbers between 1 and 500', () => {
      expect(isValidListingQuantity(1)).toBe(true);
      expect(isValidListingQuantity(500)).toBe(true);
    });

    it('rejects 0, negatives, > 500, and non-integers', () => {
      expect(isValidListingQuantity(0)).toBe(false);
      expect(isValidListingQuantity(-1)).toBe(false);
      expect(isValidListingQuantity(501)).toBe(false);
      expect(isValidListingQuantity(1.5)).toBe(false);
    });
  });

  describe('isPositiveUint256', () => {
    it('accepts positive canonical uint256 decimal strings up to 2^256 - 1', () => {
      expect(isPositiveUint256('1')).toBe(true);
      expect(isPositiveUint256('80000000000000000000')).toBe(true);
      expect(isPositiveUint256(((1n << 256n) - 1n).toString())).toBe(true);
    });

    it('rejects zero, negatives, leading zeros, scientific notation, decimals, and 2^256', () => {
      expect(isPositiveUint256('0')).toBe(false);
      expect(isPositiveUint256('-1')).toBe(false);
      expect(isPositiveUint256('01')).toBe(false);
      expect(isPositiveUint256('1e3')).toBe(false);
      expect(isPositiveUint256('1.5')).toBe(false);
      expect(isPositiveUint256((1n << 256n).toString())).toBe(false);
    });
  });

  describe('calculateListingTotalPrice', () => {
    it('multiplies arbitrary-precision unitPrice by quantity without floating-point loss', () => {
      expect(calculateListingTotalPrice('80000000000000000000', 5)).toBe(
        '400000000000000000000',
      );
    });
  });

  describe('delist helpers', () => {
    it('defines single-step delistCoupon and formats actor_scope for merchant, customer, and admin', () => {
      expect(LISTING_DELIST_STEPS).toEqual(['delistCoupon']);
      expect(delistActorScope('merchant', 'mch_1')).toBe('merchant:mch_1');
      expect(delistActorScope('customer', 'cus_1')).toBe('customer:cus_1');
      expect(delistActorScope('admin', 'adm_1')).toBe('admin:adm_1');
    });
  });
});
