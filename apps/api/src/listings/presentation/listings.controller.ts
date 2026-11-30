import { Controller, Get, Param, Query } from '@nestjs/common';
import { ChainIdPipe } from '../../common/validation/chain-id.pipe';
import { EthAddressPipe } from '../../common/validation/eth-address.pipe';
import { Uint256Pipe } from '../../common/validation/uint256-decimal.pipe';
import { CatalogUseCase } from '../application/catalog.use-case';
import { ActiveListingsQueryDto } from './dto/active-listings-query.dto';
import { DetailResponseDto, toDetailResponse } from './dto/detail-response.dto';
import { PageResponseDto, toPageResponse } from './dto/page-response.dto';

@Controller('api/v1/marketplaces')
export class ListingsController {
  constructor(private readonly catalog: CatalogUseCase) {}

  @Get(':chainId/:marketplaceAddress/listings')
  async activeListings(
    @Param('chainId', ChainIdPipe) chainId: string,
    @Param('marketplaceAddress', EthAddressPipe) marketplaceAddress: string,
    @Query() query: ActiveListingsQueryDto,
  ): Promise<PageResponseDto> {
    const page = await this.catalog.active(
      { chainId, address: marketplaceAddress },
      query.limit,
      query.offset,
    );
    return toPageResponse(
      page.items,
      page.total,
      query.limit,
      query.offset,
      page.indexedBlock,
    );
  }

  @Get(':chainId/:marketplaceAddress/listings/:listingId')
  async listingDetail(
    @Param('chainId', ChainIdPipe) chainId: string,
    @Param('marketplaceAddress', EthAddressPipe) marketplaceAddress: string,
    @Param('listingId', Uint256Pipe) listingId: string,
  ): Promise<DetailResponseDto> {
    const { listing, indexedBlock } = await this.catalog.get(
      { chainId, address: marketplaceAddress },
      listingId,
    );
    return toDetailResponse(listing, indexedBlock);
  }
}
