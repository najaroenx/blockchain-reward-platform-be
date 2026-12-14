import { Controller, HttpCode, Header, Post, Body } from '@nestjs/common';
import { CreateListingRequestDto } from './dto/create-listing-request.dto';
import { CreateListingResponseDto } from './dto/create-listing-response.dto';

/**
 * Route name/shape only, from the FEAT-08 (List on Marketplace) dev pack —
 * mocked response, no application/domain/infrastructure wiring yet.
 *
 * The dev pack's shape (async 202 + operationId + stepCount: 3) does not
 * match the real contract: `Marketplace.listCoupon(typeId, amount,
 * pricePerUnit, paymentToken)` (contracts/Marketplace.sol) is a single
 * synchronous call signed directly by the seller's own wallet — no
 * multi-step choreography like merchant onboarding's split-signer flow.
 * `couponCodeIds` has no on-chain meaning either: the contract only ever
 * sees `amount` (= couponCodeIds.length) for a fungible `typeId`; which
 * specific held coupon codes back that amount is purely this backend's own
 * `listing_item` bookkeeping (see migration 1732600000011). Needs the same
 * kind of decision pass as merchants before implementing for real — kept
 * separate from ListingsController (the real, already-shipped read side)
 * since that one must not be touched.
 */
@Controller('api/v1/listings')
export class CreateListingController {
  @Post()
  @HttpCode(202)
  @Header('Location', '/api/v1/operations/op_8f2a41')
  createListing(
    @Body() body: CreateListingRequestDto,
  ): CreateListingResponseDto {
    const quantity = body.couponCodeIds.length;
    const mock = new CreateListingResponseDto();
    mock.listingId = 'lst_19bd';
    mock.couponTypeId = body.couponTypeId;
    mock.unitPrice = body.unitPrice;
    mock.quantity = quantity;
    mock.totalPrice = (BigInt(body.unitPrice) * BigInt(quantity)).toString();
    mock.status = 'PENDING';
    mock.operationId = 'op_8f2a41';
    mock.stepCount = 3;
    return mock;
  }
}
