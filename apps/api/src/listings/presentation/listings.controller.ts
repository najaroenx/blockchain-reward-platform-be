import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiOkResponse, ApiOperation } from '@nestjs/swagger';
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
  @ApiOperation({ summary: 'List active marketplace listings' })
  @ApiOkResponse({
    description:
      'Active listings with a known coupon expiry at or after the current Unix second. Pagination counts the same listings.',
  })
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
  @ApiOperation({ summary: 'Read a marketplace listing' })
  @ApiOkResponse({
    description:
      'The listing is active only if its projected active flag is true and its known coupon expiry has not passed.',
  })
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
