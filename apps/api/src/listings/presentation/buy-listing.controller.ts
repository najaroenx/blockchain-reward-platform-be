import { Body, Controller, HttpCode, Param, Post } from '@nestjs/common';
import { BuyListingRequestDto } from './dto/buy-listing-request.dto';
import { PurchaseAcceptedResponseDto } from './dto/purchase-accepted-response.dto';

/**
 * Route name/shape only, from the FEAT-10 (Buy Coupon) dev pack — mocked
 * response, no application/domain/infrastructure wiring yet.
 *
 * Three things the dev pack gets wrong against the real contract
 * (`Marketplace.buyCoupon`/`_validatePurchase`/`_executeBuyCoupon`,
 * `Vault.lockFunds` in contracts/Marketplace.sol, BaseMarketplace.sol,
 * Vault.sol):
 *   - "ซื้อทั้งใบเท่านั้น" (whole-listing-only) is false — `buyCoupon(listingId,
 *     amount)` takes an explicit amount and decrements `listing.amount`,
 *     so partial purchases are supported on-chain.
 *   - `feeBps`/`feeAmount`/`netToSeller` don't exist on-chain at all —
 *     neither Marketplace nor Vault has any fee concept; the full
 *     `totalPrice` goes to the Vault escrow (THB) or straight to the
 *     seller (other ERC-20), none to a platform address.
 *   - "เงินยังอยู่ในบัญชีผู้ซื้อ" (money stays in the buyer's account, only
 *     the available figure drops) is false for THB: `Vault.lockFunds` does
 *     a real `transferFrom` moving the buyer's THB into the Vault
 *     contract's custody immediately, not an off-chain reservation like
 *     FEAT-05's point balances. The buyer must have already approved the
 *     Vault (THB) or the Marketplace directly (other tokens) — yet another
 *     signer/approval identity this endpoint's real implementation needs
 *     to account for.
 *
 * Kept inside ListingsModule (same as create/delist) since the route nests
 * under `/listings/{listingId}`; getPurchase/getBalance live in the new
 * purchases/ module instead, since those aren't listing-scoped.
 */
@Controller('api/v1/listings')
export class BuyListingController {
  @Post(':listingId/purchase')
  @HttpCode(202)
  buyListing(
    @Param('listingId') listingId: string,
    @Body() body: BuyListingRequestDto,
  ): PurchaseAcceptedResponseDto {
    const mock = new PurchaseAcceptedResponseDto();
    mock.purchaseId = 'pur_8f2a41';
    mock.listingId = listingId;
    mock.totalPrice = body.expectedTotalPrice;
    mock.feeBps = 0;
    mock.feeAmount = '0';
    mock.netToSeller = body.expectedTotalPrice;
    mock.status = 'PENDING';
    mock.operationId = 'op_8f2a41';
    mock.stepCount = 2;
    return mock;
  }
}
