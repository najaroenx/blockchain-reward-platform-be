import {
  Controller,
  Delete,
  Headers,
  Param,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { Response } from 'express';
import { VerifiedToken } from '../../auth/application/ports/token-verifier.port';
import { CurrentAuthContext } from '../../auth/presentation/decorators/current-subject.decorator';
import { BearerAuthGuard } from '../../auth/presentation/guards/bearer-auth.guard';
import { DelistListingUseCase } from '../application/delist-listing.use-case';
import { DelistListingResponseDto } from './dto/delist-listing-response.dto';

/**
 * FEAT-09 (Delist) — "ADMIT" step (`DELETE /api/v1/listings/:listingId`).
 * Queues a single `Marketplace.delistCoupon(uint256 listingId)` step signed by
 * the seller's custodial wallet.
 */
@ApiTags('Listings')
@ApiBearerAuth()
@Controller('api/v1/listings')
@UseGuards(BearerAuthGuard)
export class DelistListingController {
  constructor(private readonly delistListingUseCase: DelistListingUseCase) {}

  @Delete(':listingId')
  @ApiOperation({
    summary: 'Delist an active marketplace listing',
    description:
      'Admits an idempotent LISTING_DELETE operation for the listing owner (merchant or customer) or a platform admin. Missing and non-owned listings return the same 404 response.',
  })
  @ApiParam({ name: 'listingId', type: String, example: 'lst_a1b2c3d4e5f6' })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    schema: { type: 'string', minLength: 8, maxLength: 255 },
  })
  @ApiAcceptedResponse({
    type: DelistListingResponseDto,
    headers: {
      Location: {
        description: 'Operation status URL (/api/v1/operations/{operationId})',
        schema: { type: 'string' },
      },
    },
  })
  @ApiBadRequestResponse({
    description: 'Missing or invalid Idempotency-Key header',
  })
  @ApiUnauthorizedResponse({
    description: 'Missing, invalid, expired, or revoked bearer token',
  })
  @ApiForbiddenResponse({
    description: 'Authenticated seller account is not active',
  })
  @ApiNotFoundResponse({
    description: 'Listing does not exist or does not belong to the caller',
  })
  @ApiConflictResponse({
    description:
      'Listing is not ACTIVE, another operation is in flight, or Idempotency-Key was reused with another listingId',
  })
  @ApiUnprocessableEntityResponse({
    description: 'Seller custodial wallet is not LIVE',
  })
  async delistListing(
    @Param('listingId') listingId: string,
    @CurrentAuthContext() auth: VerifiedToken,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ): Promise<DelistListingResponseDto> {
    const result = await this.delistListingUseCase.execute({
      idempotencyKey,
      subject: auth.subject,
      sessionId: auth.sessionId,
      listingId,
    });
    response.status(result.httpStatus);
    response.setHeader('Location', `/api/v1/operations/${result.operationId}`);
    return DelistListingResponseDto.fromAccepted(result.body);
  }
}
