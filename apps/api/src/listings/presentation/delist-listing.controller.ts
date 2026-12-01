import { Controller, Delete, HttpCode, Param } from '@nestjs/common';
import { DelistListingResponseDto } from './dto/delist-listing-response.dto';

/**
 * Route name/shape only, from the FEAT-09 (Delist) dev pack — mocked
 * response, no application/domain/infrastructure wiring yet.
 *
 * The dev pack's two-step choreography ("cancelListing" then
 * "releaseFromVault", stepCount: 2) does not match the real contract:
 * `Marketplace.delistCoupon(uint256 listingId)` (contracts/Marketplace.sol)
 * is a single synchronous call signed directly by the seller's own wallet
 * — `_validateDelisting` only checks `listing.active` and
 * `listing.seller == msg.sender`, no Vault involvement at all. Neither
 * `cancelListing` nor `releaseFromVault` exist anywhere in the contract
 * repo. Kept separate from ListingsController (the real, already-shipped
 * read side) and from CreateListingController, one controller per
 * endpoint matching the merchants/operations precedent.
 */
@Controller('api/v1/listings')
export class DelistListingController {
  @Delete(':listingId')
  @HttpCode(202)
  delistListing(
    @Param('listingId') listingId: string,
  ): DelistListingResponseDto {
    const mock = new DelistListingResponseDto();
    mock.listingId = listingId;
    mock.status = 'ACTIVE';
    mock.operationId = 'op_8f2a41';
    mock.stepCount = 2;
    return mock;
  }
}
