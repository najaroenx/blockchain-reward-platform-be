export {
  InvalidIdempotencyKeyException,
  MissingIdempotencyKeyException,
} from '../../../idempotency/idempotency.exceptions';

export class InvalidListingPriceException extends Error {
  constructor(message = 'unitPrice must be a positive uint256 decimal string') {
    super(message);
  }
}

export class InvalidListingCouponTypeException extends Error {
  constructor(message = 'couponTypeId must be a non-empty string') {
    super(message);
  }
}

export class InvalidListingQuantityException extends Error {
  constructor(message = 'quantity must be an integer between 1 and 500') {
    super(message);
  }
}

export class InvalidPaymentPointTypeException extends Error {
  constructor(
    message = 'pointTypeId must be a non-empty string when provided',
  ) {
    super(message);
  }
}

export class ForbiddenSellerException extends Error {
  constructor(
    message = 'An active merchant administrator or customer session is required',
  ) {
    super(message);
  }
}

export class SellerNotActiveException extends Error {
  constructor(message = 'The seller account must be active') {
    super(message);
  }
}

export class SellerWalletNotReadyException extends Error {
  constructor(message = 'The seller must have a live wallet') {
    super(message);
  }
}

export class CouponTypeNotFoundException extends Error {
  constructor(couponTypeId: string) {
    super(`Coupon type ${couponTypeId} was not found`);
  }
}

export class CouponTypeNotListableException extends Error {
  constructor(
    message = 'The coupon type must be LIVE on-chain and not expired',
  ) {
    super(message);
  }
}

export class PointTypeNotFoundException extends Error {
  constructor(pointTypeId: string) {
    super(`Point type ${pointTypeId} was not found`);
  }
}

export class PointTypeNotReadyException extends Error {
  constructor(
    message = 'The payment point type must be LIVE with a deployed token contract',
  ) {
    super(message);
  }
}

export class InsufficientCouponBalanceException extends Error {
  constructor(
    message = 'The seller does not hold enough available coupons of this type',
  ) {
    super(message);
  }
}
