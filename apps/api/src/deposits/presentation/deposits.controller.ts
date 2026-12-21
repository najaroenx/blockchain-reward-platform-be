import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpException,
  Param,
  Post,
  Res,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiResponse,
  ApiForbiddenResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { z } from 'zod';
import { VerifiedToken } from '../../auth/application/ports/token-verifier.port';
import { CurrentAuthContext } from '../../auth/presentation/decorators/current-subject.decorator';
import { Roles } from '../../auth/presentation/decorators/roles.decorator';
import { ActorKind } from '../../common/domain/enums';
import {
  DepositError,
  DepositErrorCode,
  DepositRateLimitedError,
} from '../application/deposit.error';
import { DepositsUseCase } from '../application/use-cases/deposits.use-case';
import {
  bahtPattern,
  bahtToSatangSchema,
  satangToBaht,
} from '../domain/deposit';
import { DepositCreatedResponseDto } from './dto/deposit-created-response.dto';
import { DepositViewResponseDto } from './dto/deposit-view-response.dto';

const requestSchema = z.strictObject({
  merchantId: z.string().trim().min(1).max(128),
  amount: bahtToSatangSchema,
});
// Keep persisted receipts and idempotency fingerprints in integer satang.
function publicDeposit<T extends { amountSatang: string }>({
  amountSatang,
  ...fields
}: T) {
  return { ...fields, amount: satangToBaht(amountSatang) };
}

const keyHeader = 'Idempotency-Key';
const statusByError: Record<DepositErrorCode, number> = {
  VALIDATION_FAILED: 400,
  FORBIDDEN: 403,
  MERCHANT_NOT_FOUND: 404,
  RATE_LIMITED: 429,
  DEPOSIT_NOT_FOUND: 404,
  DEPOSIT_UNAVAILABLE: 503,
};

function asHttpError(error: unknown) {
  return error instanceof DepositError
    ? new HttpException(
        { code: error.code, message: error.message },
        statusByError[error.code],
      )
    : error;
}

@ApiBearerAuth()
@ApiTags('Deposits')
@ApiUnauthorizedResponse({
  description: 'A valid administrator session is required.',
})
@ApiServiceUnavailableResponse({
  description: 'The deposit store is unavailable.',
})
@Controller(['v1/deposits', 'api/v1/deposits'])
export class DepositsController {
  constructor(private readonly deposits: DepositsUseCase) {}

  @Post()
  @Roles(ActorKind.PLATFORM_ADMIN)
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Confirm a manual THB deposit as a platform administrator',
  })
  @ApiHeader({
    name: keyHeader,
    required: true,
    schema: { type: 'string', minLength: 8, maxLength: 255 },
  })
  @ApiBody({
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['merchantId', 'amount'],
      properties: {
        merchantId: { type: 'string', example: 'mch_example' },
        amount: {
          type: 'string',
          example: '100.50',
          description: 'THB as a decimal string with up to two decimal places.',
          pattern: bahtPattern.source,
        },
      },
    },
  })
  @ApiCreatedResponse({ type: DepositCreatedResponseDto })
  @ApiOkResponse({
    type: DepositCreatedResponseDto,
    description: 'Replay of a saved confirmation.',
  })
  @ApiBadRequestResponse({ description: 'Invalid deposit or key.' })
  @ApiForbiddenResponse({
    description: 'Platform administrator and active merchant required.',
  })
  @ApiConflictResponse({ description: 'Idempotency key conflict.' })
  @ApiNotFoundResponse({ description: 'Merchant not found.' })
  @ApiResponse({
    status: 429,
    description: 'Merchant deposit rate limit exceeded.',
  })
  async createDeposit(
    @CurrentAuthContext() identity: VerifiedToken,
    @Headers(keyHeader) key: string | undefined,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    const request = requestSchema.safeParse(body);
    if (!request.success)
      throw asHttpError(
        new DepositError(
          'VALIDATION_FAILED',
          'Provide merchantId and a positive THB amount as a string with up to two decimal places.',
        ),
      );
    try {
      const result = await this.deposits.create(identity, key, {
        merchantId: request.data.merchantId,
        amountSatang: request.data.amount,
      });
      response.status(result.replayed ? 200 : 201);
      return publicDeposit(result.body);
    } catch (error) {
      if (error instanceof DepositRateLimitedError) {
        response.setHeader('Retry-After', error.retryAfterSeconds);
      }
      throw asHttpError(error);
    }
  }

  @Get(':depositId')
  @Roles(ActorKind.PLATFORM_ADMIN, ActorKind.MERCHANT_ADMIN)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Read a deposit as its merchant or a platform administrator',
  })
  @ApiOkResponse({ type: DepositViewResponseDto })
  @ApiNotFoundResponse({
    description:
      'No deposit with this ID belongs to the authenticated merchant.',
  })
  async getDeposit(
    @CurrentAuthContext() identity: VerifiedToken,
    @Param('depositId') depositId: string,
  ) {
    try {
      return publicDeposit(await this.deposits.get(identity, depositId));
    } catch (error) {
      throw asHttpError(error);
    }
  }
}
