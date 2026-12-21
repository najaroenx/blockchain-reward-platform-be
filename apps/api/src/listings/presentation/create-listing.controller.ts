import {
  Body,
  Controller,
  Headers,
  Post,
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
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { Response } from 'express';
import { VerifiedToken } from '../../auth/application/ports/token-verifier.port';
import { CurrentAuthContext } from '../../auth/presentation/decorators/current-subject.decorator';
import { BearerAuthGuard } from '../../auth/presentation/guards/bearer-auth.guard';
import { CreateListingUseCase } from '../application/create-listing.use-case';
import { CreateListingRequestDto } from './dto/create-listing-request.dto';
import { CreateListingResponseDto } from './dto/create-listing-response.dto';

/**
 * FEAT-08 List on Marketplace — "ADMIT" step (`POST /api/v1/listings`).
 * Supports both Seller primary THB listings (`pointTypeId` omitted) and
 * Marketer / reseller Point ERC-20 listings (`pointTypeId` provided).
 * Queues the verified two-step on-chain operation (`setApprovalForAll` ->
 * `listCoupon`) into `outbox` (`listing.create.v1`).
 */
@ApiTags('Listings')
@ApiBearerAuth()
@Controller('api/v1/listings')
@UseGuards(BearerAuthGuard)
export class CreateListingController {
  constructor(private readonly createListingUseCase: CreateListingUseCase) {}

  @Post()
  @ApiOperation({
    summary: 'Create a coupon listing settled in THB or a Point ERC-20 token',
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    schema: { type: 'string', minLength: 8, maxLength: 255 },
  })
  @ApiAcceptedResponse({
    description: 'Listing accepted and queued for on-chain submission.',
    type: CreateListingResponseDto,
  })
  @ApiBadRequestResponse({
    description: 'Invalid request body or missing/invalid Idempotency-Key.',
  })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid bearer token.' })
  @ApiForbiddenResponse({ description: 'Seller account is not active.' })
  @ApiNotFoundResponse({ description: 'Coupon type or point type not found.' })
  @ApiConflictResponse({ description: 'Idempotency-Key conflict.' })
  @ApiUnprocessableEntityResponse({
    description:
      'Seller wallet, coupon type, point type, or available coupon balance is not ready.',
  })
  async createListing(
    @CurrentAuthContext() auth: VerifiedToken,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: CreateListingRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<CreateListingResponseDto> {
    const result = await this.createListingUseCase.execute({
      idempotencyKey,
      subject: auth.subject,
      sessionId: auth.sessionId,
      couponTypeId: body.couponTypeId,
      unitPrice: body.unitPrice,
      quantity: body.quantity,
      pointTypeId: body.pointTypeId,
    });

    response.status(result.httpStatus);
    response.setHeader('Location', `/api/v1/operations/${result.operationId}`);
    return CreateListingResponseDto.fromAccepted(result.body);
  }
}
