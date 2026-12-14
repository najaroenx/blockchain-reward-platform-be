import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  MarketplaceListingProjectionEntity,
  MarketplaceProjectionCheckpointEntity,
} from '@app/database';
import { registerException } from '../common/http/exception-registry';
import { CatalogUseCase } from './application/catalog.use-case';
import { ListingNotFoundException } from './application/exceptions/listing-not-found.exception';
import { ProjectionUnavailableException } from './application/exceptions/projection-unavailable.exception';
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

@Module({
  imports: [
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
    {
      provide: CatalogUseCase,
      useFactory: (reader: SqlListingReader) => new CatalogUseCase(reader),
      inject: [SqlListingReader],
    },
  ],
})
export class ListingsModule {}
