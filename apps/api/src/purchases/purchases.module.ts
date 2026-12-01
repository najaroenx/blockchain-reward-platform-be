import { Module } from '@nestjs/common';
import { BalanceController } from './presentation/balance.controller';
import { PurchasesController } from './presentation/purchases.controller';

/**
 * Presentation-only for now — see merchants.module.ts for why. `buyListing`
 * (POST /api/v1/listings/:listingId/purchase) lives in ListingsModule
 * instead, since that route nests under /listings; this module covers the
 * purchase/balance resources that don't.
 */
@Module({
  controllers: [PurchasesController, BalanceController],
})
export class PurchasesModule {}
