import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { RedeemAcceptedResponseDto } from './dto/redeem-accepted-response.dto';
import { RedeemRequestDto } from './dto/redeem-request.dto';

/**
 * Route name/shape only, from the FEAT-11 (Redeem Coupon) dev pack —
 * mocked response, no application/domain/infrastructure wiring yet.
 *
 * The dev pack's "2 steps on chain, burnCoupon then releaseFundsPartial,
 * step 1 must finish before step 2, MANUAL_REVIEW if step 2 fails because
 * the chain can't be rolled back" is wrong, and matters more than the
 * similar mistakes on merchants/listings because it drives an entire
 * error-handling design that can't occur:
 *
 *   `Coupon.redeem`/`redeemFrom` (holder- or owner-signed, contracts/
 *   abstracts/BaseCoupon.sol) burns the tokens, then calls
 *   `Marketplace.onCouponRedeemed` *in the same call stack*, which calls
 *   `_releaseEscrowForSellers` → `Vault.releaseFundsPartial`
 *   (contracts/abstracts/BaseMarketplace.sol, contracts/Vault.sol) —
 *   still the same transaction. It is one atomic call with one signer:
 *   if the fund release reverts, the burn reverts with it. There is no
 *   on-chain state where "step 1" succeeded and "step 2" didn't — the
 *   operation/operation_step bookkeeping for this feature should reflect
 *   a single step, not two, once implemented for real.
 *
 * Kept inside the existing (until now empty) CouponsModule — redeeming a
 * coupon is squarely its bounded context.
 */
@Controller('api/v1/coupons')
export class RedeemCouponController {
  @Post('redeem')
  @HttpCode(202)
  redeemCoupon(@Body() _body: RedeemRequestDto): RedeemAcceptedResponseDto {
    const mock = new RedeemAcceptedResponseDto();
    mock.operationId = 'op_8f2a41';
    mock.status = 'PENDING';
    mock.couponCodeId = 'cc_19bd';
    mock.settlement = {
      amount: '50000000000000000000',
      currency: 'THB',
      decimals: 18,
    };
    return mock;
  }
}
