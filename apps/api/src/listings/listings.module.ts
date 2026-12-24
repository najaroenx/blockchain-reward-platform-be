import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  MarketplaceListingProjectionEntity,
  MarketplaceProjectionCheckpointEntity,
} from '@app/database';
import { AuthModule } from '../auth/auth.module';
import { registerException } from '../common/http/exception-registry';
import { IdempotencyModule } from '../idempotency/idempotency.module';
import { CatalogUseCase } from './application/catalog.use-case';
import { CreateListingUseCase } from './application/create-listing.use-case';
import { DelistListingUseCase } from './application/delist-listing.use-case';
import {
  CouponTypeNotFoundException,
  CouponTypeNotListableException,
  ForbiddenSellerException,
  InsufficientCouponBalanceException,
  InvalidListingCouponTypeException,
  InvalidListingPriceException,
  InvalidListingQuantityException,
  InvalidPaymentPointTypeException,
  PointTypeNotFoundException,
  PointTypeNotReadyException,
  SellerNotActiveException,
  SellerWalletNotReadyException,
} from './application/exceptions/create-listing.exceptions';
import {
  ListingBusyException,
  ListingNotActiveException,
} from './application/exceptions/delist-listing.exceptions';
import { ListingNotFoundException } from './application/exceptions/listing-not-found.exception';
import { ProjectionUnavailableException } from './application/exceptions/projection-unavailable.exception';
import { SqlListingCreate } from './infrastructure/sql-listing-create';
import { SqlListingDelist } from './infrastructure/sql-listing-delist';
import { SqlListingReader } from './infrastructure/sql-listing-reader';
import { BuyListingController } from './presentation/buy-listing.controller';
import { CreateListingController } from './presentation/create-listing.controller';
import { DelistListingController } from './presentation/delist-listing.controller';
import { ListingsController } from './presentation/listings.controller';

registerException(
  ProjectionUnavailableException,
  503,
  'projection_unavailable',
);
registerException(ListingNotFoundException, 404, 'listing_not_found');
registerException(InvalidListingPriceException, 400, 'invalid_unit_price');
registerException(
  InvalidListingCouponTypeException,
  400,
  'invalid_coupon_type',
);
registerException(
  InvalidListingQuantityException,
  400,
  'invalid_listing_quantity',
);
registerException(InvalidPaymentPointTypeException, 400, 'invalid_point_type');
registerException(ForbiddenSellerException, 403, 'forbidden');
registerException(SellerNotActiveException, 403, 'seller_not_active');
registerException(
  SellerWalletNotReadyException,
  422,
  'seller_wallet_not_ready',
);
registerException(CouponTypeNotFoundException, 404, 'coupon_type_not_found');
registerException(
  CouponTypeNotListableException,
  422,
  'coupon_type_not_listable',
);
registerException(PointTypeNotFoundException, 404, 'point_type_not_found');
registerException(PointTypeNotReadyException, 422, 'point_type_not_ready');
registerException(
  InsufficientCouponBalanceException,
  422,
  'insufficient_coupon_balance',
);
registerException(ListingNotActiveException, 409, 'LISTING_NOT_ACTIVE');
registerException(ListingBusyException, 409, 'LISTING_BUSY');

@Module({
  imports: [
    AuthModule,
    IdempotencyModule,
    TypeOrmModule.forFeature([
      MarketplaceProjectionCheckpointEntity,
      MarketplaceListingProjectionEntity,
    ]),
  ],
  controllers: [
    ListingsController,
    CreateListingController,
    DelistListingController,
    BuyListingController,
  ],
  providers: [
    SqlListingReader,
    SqlListingCreate,
    SqlListingDelist,
    {
      provide: CatalogUseCase,
      useFactory: (reader: SqlListingReader) => new CatalogUseCase(reader),
      inject: [SqlListingReader],
    },
    {
      provide: CreateListingUseCase,
      useFactory: (creator: SqlListingCreate) =>
        new CreateListingUseCase(creator),
      inject: [SqlListingCreate],
    },
    {
      provide: DelistListingUseCase,
      useFactory: (delister: SqlListingDelist) =>
        new DelistListingUseCase(delister),
      inject: [SqlListingDelist],
    },
  ],
})
export class ListingsModule {}
