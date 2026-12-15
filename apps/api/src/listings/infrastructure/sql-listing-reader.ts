import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  MarketplaceListingProjectionEntity,
  MarketplaceProjectionCheckpointEntity,
} from '@app/database';
import { Listing } from '../domain/listing.vo';
import { Marketplace } from '../domain/marketplace.vo';
import {
  ActiveListingsResult,
  ListingReaderPort,
} from '../application/ports/listing-reader.port';
import { toDomainListing } from './mappers/listing.mapper';

// The expiry second is inclusive. An unknown expiry does not qualify.
const activeAt = 'listing.active AND listing.couponExpiresAt >= :nowSeconds';

@Injectable()
export class SqlListingReader implements ListingReaderPort {
  constructor(
    @InjectRepository(MarketplaceProjectionCheckpointEntity)
    private readonly checkpoints: Repository<MarketplaceProjectionCheckpointEntity>,
    @InjectRepository(MarketplaceListingProjectionEntity)
    private readonly listings: Repository<MarketplaceListingProjectionEntity>,
  ) {}

  async checkpoint(marketplace: Marketplace): Promise<number | null> {
    const row = await this.checkpoints.findOne({
      where: {
        chainId: marketplace.chainId,
        marketplaceAddress: marketplace.address,
      },
    });
    return row ? Number(row.indexedBlock) : null;
  }

  async activeListings(
    marketplace: Marketplace,
    limit: number,
    offset: number,
  ): Promise<ActiveListingsResult> {
    const [rows, total] = await this.catalogQuery(marketplace)
      .andWhere(activeAt)
      .orderBy('listing.listedAt', 'DESC')
      .addOrderBy('listing.listingId', 'ASC')
      .take(limit)
      .skip(offset)
      .getManyAndCount();
    return { items: rows.map(toDomainListing), total };
  }

  async find(
    marketplace: Marketplace,
    listingId: string,
  ): Promise<Listing | null> {
    const {
      entities: [row],
      raw: [result],
    } = await this.catalogQuery(marketplace)
      .andWhere({ listingId })
      .addSelect(`COALESCE(${activeAt}, FALSE)`, 'effective_active')
      .getRawAndEntities<{ effective_active: boolean }>();
    return row
      ? { ...toDomainListing(row), active: result.effective_active }
      : null;
  }

  private catalogQuery(marketplace: Marketplace) {
    return this.listings
      .createQueryBuilder('listing')
      .where({
        chainId: marketplace.chainId,
        marketplaceAddress: marketplace.address,
      })
      .setParameter('nowSeconds', Math.floor(Date.now() / 1000));
  }
}
