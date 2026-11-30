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
    const [rows, total] = await this.listings.findAndCount({
      where: {
        chainId: marketplace.chainId,
        marketplaceAddress: marketplace.address,
        active: true,
      },
      // listingId is VARCHAR, so this sorts lexicographically — same as the
      // legacy-python column (also VARCHAR), not a numeric sort.
      order: { listedAt: 'DESC', listingId: 'ASC' },
      take: limit,
      skip: offset,
    });
    return { items: rows.map(toDomainListing), total };
  }

  async find(
    marketplace: Marketplace,
    listingId: string,
  ): Promise<Listing | null> {
    const row = await this.listings.findOne({
      where: {
        chainId: marketplace.chainId,
        marketplaceAddress: marketplace.address,
        listingId,
      },
    });
    return row ? toDomainListing(row) : null;
  }
}
