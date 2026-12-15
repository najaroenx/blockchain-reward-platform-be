import {
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpException,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOperation,
  ApiResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Response } from 'express';
import { z } from 'zod';
import { VerifiedToken } from '../../auth/application/ports/token-verifier.port';
import { CurrentAuthContext } from '../../auth/presentation/decorators/current-subject.decorator';
import { BearerAuthGuard } from '../../auth/presentation/guards/bearer-auth.guard';
import {
  RedeemAdmissionError,
  RedeemErrorCode,
  RedeemRateLimitedError,
} from '../application/redeem-admission.error';
import { AdmitRedemptionUseCase } from '../application/use-cases/admit-redemption.use-case';
import {
  redeemAmount,
  redeemTypeIdPattern,
  redeemTypeIdSchema,
} from '../domain/redeem-type';

const requestSchema = z.strictObject({ typeId: redeemTypeIdSchema });
const keyHeader = 'Idempotency-Key';
const typeIdProperty = {
  type: 'string',
  pattern: redeemTypeIdPattern.source,
  example: '1',
};
const errorStatus: Record<RedeemErrorCode, number> = {
  REDEEM_UNAVAILABLE: 503,
  WALLET_FORBIDDEN: 403,
  COUPON_TYPE_NOT_FOUND: 404,
  IDEMPOTENCY_KEY_IN_PROGRESS: 409,
  IDEMPOTENCY_KEY_REUSED: 409,
  RATE_LIMITED: 429,
};

@ApiTags('Coupons')
@ApiBearerAuth()
@UseGuards(BearerAuthGuard)
@Controller(['v1/coupons', 'api/v1/coupons'])
export class RedeemCouponController {
  constructor(private readonly redeem: AdmitRedemptionUseCase) {}

  @Post('redeem')
  @HttpCode(202)
  @ApiOperation({
    summary: 'Queue redemption of one coupon from the authenticated wallet',
  })
  @ApiHeader({
    name: keyHeader,
    required: true,
    schema: { type: 'string', minLength: 8, maxLength: 255 },
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['typeId'],
      additionalProperties: false,
      properties: { typeId: typeIdProperty },
    },
  })
  @ApiAcceptedResponse({
    description:
      'The redemption request was queued. Follow operationId for the result.',
    schema: {
      type: 'object',
      required: ['operationId', 'status', 'typeId', 'amount'],
      properties: {
        operationId: { type: 'string', example: 'op_example' },
        status: { type: 'string', enum: ['PENDING'] },
        typeId: typeIdProperty,
        amount: { type: 'string', enum: [redeemAmount] },
      },
    },
  })
  @ApiBadRequestResponse({ description: 'Invalid request or Idempotency-Key.' })
  @ApiUnauthorizedResponse({ description: 'A valid access token is required.' })
  @ApiForbiddenResponse({
    description: 'This user has no authorized wallet in the current session.',
  })
  @ApiNotFoundResponse({
    description: 'Unknown coupon type in the configured deployment.',
  })
  @ApiConflictResponse({
    description:
      'The idempotency key is already in progress or assigned to a different request.',
  })
  @ApiResponse({
    status: 429,
    description: 'The wallet owner reached the redemption request limit.',
    headers: { 'Retry-After': { schema: { type: 'integer', minimum: 1 } } },
  })
  @ApiServiceUnavailableResponse({
    description: 'Redemption admission is disabled.',
  })
  async redeemCoupon(
    @CurrentAuthContext() identity: VerifiedToken,
    @Headers(keyHeader) key: string | undefined,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    if (!key) {
      throw new HttpException(
        {
          code: 'IDEMPOTENCY_KEY_REQUIRED',
          message: 'Idempotency-Key is required.',
        },
        400,
      );
    }
    if (!key.trim() || key.length < 8 || key.length > 255) {
      throw new HttpException(
        {
          code: 'VALIDATION_FAILED',
          message: 'Idempotency-Key must be 8–255 characters long.',
        },
        400,
      );
    }
    const request = requestSchema.safeParse(body);
    if (!request.success) {
      throw new HttpException(
        {
          code: 'VALIDATION_FAILED',
          message:
            'Provide only typeId as a positive canonical uint256 decimal string.',
        },
        400,
      );
    }

    try {
      return await this.redeem.execute(identity, request.data.typeId, key);
    } catch (error) {
      if (error instanceof RedeemRateLimitedError) {
        response.setHeader('Retry-After', error.retryAfterSeconds);
      }
      if (error instanceof RedeemAdmissionError) {
        throw new HttpException(
          { code: error.code, message: error.message },
          errorStatus[error.code],
        );
      }
      throw error;
    }
  }
}
