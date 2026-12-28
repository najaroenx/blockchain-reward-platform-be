import { IdempotencyOperation } from '../../idempotency/idempotency-scope';
import { MerchantRequiredException } from '../../auth/application/exceptions/auth.exceptions';
import { ActorKind } from '../../common/domain/enums';
import { HashPrefix, recordId } from '../../common/hash.util';
import {
  prepareIdempotency,
  requireIdempotencyKey,
} from '../../idempotency/idempotency-request';
import {
  calculateListingTotalPrice,
  isPositiveUint256,
  isValidListingQuantity,
  LISTING_CREATE_STEPS,
  ListingCreate,
  ListingPaymentKind,
  ListingSellerKind,
  ListingStatus,
} from '../domain/listing.vo';
import {
  CreateListingAcceptedBody,
  CreateListingCommand,
  CreateListingOutcome,
} from './dto/create-listing-command.dto';
import {
  ForbiddenSellerException,
  InvalidListingCouponTypeException,
  InvalidListingPriceException,
  InvalidListingQuantityException,
  InvalidPaymentPointTypeException,
} from './exceptions/create-listing.exceptions';
import {
  CreateListingWrite,
  ListingCreatePort,
  ListingSellerAuth,
} from './ports/listing-create.port';

function resolveSellerAuth(command: CreateListingCommand): ListingSellerAuth {
  const { subject, sessionId } = command;
  if (subject.kind === ActorKind.MERCHANT_ADMIN && subject.id) {
    if (!subject.merchantId) {
      throw new MerchantRequiredException();
    }
    return {
      actor: ActorKind.MERCHANT_ADMIN,
      sellerKind: ListingSellerKind.MERCHANT,
      sellerId: subject.merchantId,
      adminId: subject.id,
      sessionId,
    };
  }
  if (subject.kind === ActorKind.CUSTOMER && subject.id) {
    return {
      actor: ActorKind.CUSTOMER,
      sellerKind: ListingSellerKind.CUSTOMER,
      sellerId: subject.id,
      sessionId,
    };
  }
  throw new ForbiddenSellerException();
}

function resolvePayment(rawPointTypeId: string | undefined): {
  paymentKind: ListingPaymentKind;
  pointTypeId: string | null;
} {
  if (rawPointTypeId === undefined) {
    return { paymentKind: ListingPaymentKind.THB, pointTypeId: null };
  }
  if (!rawPointTypeId.trim()) {
    throw new InvalidPaymentPointTypeException();
  }
  return { paymentKind: ListingPaymentKind.POINT, pointTypeId: rawPointTypeId };
}

/**
 * Plain class, no Nest/TypeORM — orchestrates FEAT-08 "ADMIT" for both:
 *   1. Seller primary listing settled in THB (`pointTypeId` omitted)
 *   2. Marketer / reseller listing settled in a Point ERC-20 token (`pointTypeId` set)
 */
export class CreateListingUseCase {
  constructor(private readonly repository: ListingCreatePort) {}

  async execute(command: CreateListingCommand): Promise<CreateListingOutcome> {
    const idempotencyKey = requireIdempotencyKey(command.idempotencyKey);
    const auth = resolveSellerAuth(command);

    if (!command.couponTypeId?.trim()) {
      throw new InvalidListingCouponTypeException();
    }
    if (!isPositiveUint256(command.unitPrice)) {
      throw new InvalidListingPriceException();
    }
    if (!isValidListingQuantity(command.quantity)) {
      throw new InvalidListingQuantityException();
    }
    const { paymentKind, pointTypeId } = resolvePayment(command.pointTypeId);

    const idempotency = prepareIdempotency({
      key: idempotencyKey,
      actor: { kind: auth.sellerKind, id: auth.sellerId },
      operation: IdempotencyOperation.CREATE_LISTING,
      payload: {
        couponTypeId: command.couponTypeId,
        unitPrice: command.unitPrice,
        quantity: command.quantity,
        pointTypeId,
      },
    });

    const listingId = recordId(HashPrefix.LISTING);
    const operationId = recordId(HashPrefix.OP);
    const createdAt = new Date();
    const totalPrice = calculateListingTotalPrice(
      command.unitPrice,
      command.quantity,
    );

    const listing: ListingCreate = {
      listingId,
      sellerKind: auth.sellerKind,
      sellerId: auth.sellerId,
      couponTypeId: command.couponTypeId,
      unitPrice: command.unitPrice,
      quantity: command.quantity,
      totalPrice,
      paymentKind,
      pointTypeId,
      status: ListingStatus.PENDING,
      createdAt,
    };

    const body: CreateListingAcceptedBody = {
      listingId,
      couponTypeId: listing.couponTypeId,
      unitPrice: listing.unitPrice,
      quantity: listing.quantity,
      totalPrice: listing.totalPrice,
      paymentKind: listing.paymentKind,
      pointTypeId: listing.pointTypeId,
      status: listing.status,
      operationId,
      stepCount: LISTING_CREATE_STEPS.length,
    };

    const write: CreateListingWrite = {
      auth,
      scope: idempotency.scope,
      idempotencyKey: idempotency.idempotencyKey,
      fingerprint: idempotency.fingerprint,
      idempotencyExpiresAt: idempotency.expiresAt,
      listing,
      operationId,
      outboxId: recordId(HashPrefix.OBX),
      responseStatus: 202,
      responseBody: { ...body },
    };

    const result = await this.repository.create(write);
    const acceptedBody =
      result.responseBody as unknown as CreateListingAcceptedBody;

    return {
      httpStatus: result.responseStatus,
      operationId: acceptedBody.operationId ?? operationId,
      body: acceptedBody,
    };
  }
}
