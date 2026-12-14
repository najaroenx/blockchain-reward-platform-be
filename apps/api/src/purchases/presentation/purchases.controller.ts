import { Controller, Get, Param } from '@nestjs/common';
import { PurchaseViewResponseDto } from './dto/purchase-view-response.dto';

/**
 * Route name/shape only, from the FEAT-10 dev pack's `getPurchase` —
 * mocked response, no application/domain/infrastructure wiring yet. See
 * buy-listing.controller.ts (apps/api/src/listings/presentation/) for the
 * discrepancies found against the real contract before scaffolding this
 * feature — `feeBps`/`feeAmount`/`netToSeller` here are mocked as zero/
 * full-price for the same reason: no fee concept exists on-chain.
 */
@Controller('api/v1/purchases')
export class PurchasesController {
  @Get(':purchaseId')
  getPurchase(
    @Param('purchaseId') purchaseId: string,
  ): PurchaseViewResponseDto {
    const mock = new PurchaseViewResponseDto();
    mock.purchaseId = purchaseId;
    mock.listingId = 'lst_19bd';
    mock.buyerKind = 'CUSTOMER';
    mock.buyerId = 'cus_19bd';
    mock.sellerKind = 'MERCHANT';
    mock.sellerId = 'mch_8f2a41';
    mock.unitPrice = '80000000000000000000';
    mock.quantity = 5;
    mock.totalPrice = '400000000000000000000';
    mock.feeBps = 0;
    mock.feeAmount = '0';
    mock.netToSeller = '400000000000000000000';
    mock.status = 'PENDING';
    mock.createdAt = new Date().toISOString();
    mock.settledAt = null;
    return mock;
  }
}
