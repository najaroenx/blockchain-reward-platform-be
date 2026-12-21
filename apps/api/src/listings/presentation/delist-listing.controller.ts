import {
  Controller,
  Delete,
  Headers,
  Param,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { VerifiedToken } from '../../auth/application/ports/token-verifier.port';
import { CurrentAuthContext } from '../../auth/presentation/decorators/current-subject.decorator';
import { BearerAuthGuard } from '../../auth/presentation/guards/bearer-auth.guard';
import { DelistListingUseCase } from '../application/delist-listing.use-case';
import { DelistListingResponseDto } from './dto/delist-listing-response.dto';

/**
 * FEAT-09 (Delist) — skeleton wired to DelistListingUseCase.
 * `Marketplace.delistCoupon(uint256 listingId)` is a single step signed by
 * the seller's wallet.
 */
@ApiTags('Listings')
@ApiBearerAuth()
@Controller('api/v1/listings')
@UseGuards(BearerAuthGuard)
export class DelistListingController {
  constructor(private readonly delistListingUseCase: DelistListingUseCase) {}

  @Delete(':listingId')
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    schema: { type: 'string', minLength: 8, maxLength: 255 },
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
    const dto = new DelistListingResponseDto();
    dto.listingId = result.body.listingId;
    dto.status = result.body.status;
    dto.operationId = result.body.operationId;
    dto.stepCount = result.body.stepCount;
    return dto;
  }
}
