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
  UseGuards,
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
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { z } from 'zod';
import { VerifiedToken } from '../../auth/application/ports/token-verifier.port';
import { CurrentAuthContext } from '../../auth/presentation/decorators/current-subject.decorator';
import { BearerAuthGuard } from '../../auth/presentation/guards/bearer-auth.guard';
import {
  DepositError,
  DepositErrorCode,
  DepositRateLimitedError,
} from '../application/deposit.error';
import { DepositsUseCase } from '../application/use-cases/deposits.use-case';
import { amountSatangPattern, amountSatangSchema } from '../domain/deposit';
import { DepositCreatedResponseDto } from './dto/deposit-created-response.dto';
import { DepositViewResponseDto } from './dto/deposit-view-response.dto';

const requestSchema = z.strictObject({ amountSatang: amountSatangSchema });
const keyHeader = 'Idempotency-Key';
const statusByError: Record<DepositErrorCode, number> = {
  UNAUTHENTICATED: 401,
  VALIDATION_FAILED: 400,
  IDEMPOTENCY_KEY_IN_PROGRESS: 409,
  IDEMPOTENCY_KEY_REUSED: 409,
  RATE_LIMITED: 429,
  DEPOSIT_NOT_FOUND: 404,
  DEPOSIT_UNAVAILABLE: 503,
  PAYMENT_UNAVAILABLE: 503,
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
  description: 'A valid merchant administrator session is required.',
})
@ApiServiceUnavailableResponse({
  description: 'The deposit store or checkout adapter is unavailable.',
})
@UseGuards(BearerAuthGuard)
@Controller(['v1/deposits', 'api/v1/deposits'])
export class DepositsController {
  constructor(private readonly deposits: DepositsUseCase) {}

  @Post()
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Create a pending deposit and return checkout instructions',
  })
  @ApiHeader({
    name: keyHeader,
    required: true,
    schema: { type: 'string', minLength: 8, maxLength: 255 },
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['amountSatang'],
      additionalProperties: false,
      properties: {
        amountSatang: {
          type: 'string',
          pattern: amountSatangPattern.source,
          example: '10050',
          description:
            'Integer satang within the configured per-deposit limits.',
        },
      },
    },
  })
  @ApiCreatedResponse({ type: DepositCreatedResponseDto })
  @ApiOkResponse({
    type: DepositCreatedResponseDto,
    description: 'Replay of the original payment instructions.',
  })
  @ApiBadRequestResponse({ description: 'Invalid amount or Idempotency-Key.' })
  @ApiConflictResponse({
    description:
      'The idempotency key is in progress or belongs to a different request.',
  })
  @ApiResponse({
    status: 429,
    description: 'The merchant reached the checkout rate limit.',
    headers: { 'Retry-After': { schema: { type: 'integer', minimum: 1 } } },
  })
  async createDeposit(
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
          code: 'IDEMPOTENCY_KEY_INVALID',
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
          message: 'Provide only amountSatang as a positive integer string.',
        },
        400,
      );
    }
    try {
      const result = await this.deposits.create(
        identity,
        key,
        request.data.amountSatang,
      );
      response.status(result.replayed ? 200 : 201);
      return result.body;
    } catch (error) {
      if (error instanceof DepositRateLimitedError) {
        response.setHeader('Retry-After', error.retryAfterSeconds);
      }
      throw asHttpError(error);
    }
  }

  @Get(':depositId')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Read a deposit belonging to the authenticated merchant',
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
      return await this.deposits.get(identity, depositId);
    } catch (error) {
      throw asHttpError(error);
    }
  }
}
