import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpException,
  Param,
  Post,
  Req,
  Res,
  ValidationPipe,
} from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
  ApiHeader,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Request, Response } from 'express';
import { GetMerchantUseCase } from '../application/get-merchant.use-case';
import { OnboardMerchantUseCase } from '../application/onboard-merchant.use-case';
import { CreateMerchantRequestDto } from './dto/create-merchant-request.dto';
import { CreateMerchantResponseDto } from './dto/create-merchant-response.dto';
import { MerchantResponseDto } from './dto/merchant-response.dto';
import { MerchantSignupRateLimit } from './merchant-signup-rate-limit';

const signupBodyPipe = new ValidationPipe({
  expectedType: CreateMerchantRequestDto,
  transform: true,
  whitelist: true,
  forbidNonWhitelisted: true,
  exceptionFactory: () =>
    new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'Invalid merchant registration.',
    }),
});

/**
 * FEAT-01 Merchant Onboarding — "ADMIT" step only (sequence steps 1–21 in
 * merchants/IMPLEMENTATION_PLAN.md Phase 1). The async PROVISION worker
 * steps (whitelistMerchant/setApprovalForAll on-chain, Phase 2) are not
 * built — `provisioning.status` stays PENDING until that lands.
 */
@ApiTags('Merchants')
@Controller('api/v1/merchants')
export class MerchantsController {
  constructor(
    private readonly onboardMerchant: OnboardMerchantUseCase,
    private readonly getMerchant: GetMerchantUseCase,
    private readonly signupRateLimit: MerchantSignupRateLimit,
  ) {}

  @Post()
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    schema: { type: 'string', minLength: 8, maxLength: 255 },
  })
  @ApiBody({ type: CreateMerchantRequestDto })
  @ApiCreatedResponse({
    type: CreateMerchantResponseDto,
    headers: { Location: { schema: { type: 'string' } } },
  })
  @ApiResponse({
    status: 400,
    description: 'Invalid signup or idempotency key.',
  })
  @ApiResponse({ status: 409, description: 'Email or idempotency conflict.' })
  @ApiResponse({
    status: 429,
    description: 'Signup rate limit reached.',
    headers: { 'Retry-After': { schema: { type: 'integer' } } },
  })
  @ApiResponse({
    status: 503,
    description: 'Signup or wallet reservation is unavailable.',
  })
  async createMerchant(
    @Body(signupBodyPipe) input: unknown,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<Record<string, unknown>> {
    const delay = this.signupRateLimit.retryAfter(request.ip ?? 'unknown');
    if (delay !== null) {
      response.setHeader('Retry-After', delay);
      throw new HttpException(
        { code: 'RATE_LIMITED', message: 'Too many registration requests.' },
        429,
      );
    }
    const body = input as CreateMerchantRequestDto;
    const outcome = await this.onboardMerchant.execute({
      idempotencyKey,
      name: body.name,
      admin: body.admin,
    });
    response.status(outcome.httpStatus);
    if (typeof outcome.body.merchantId === 'string') {
      response.setHeader(
        'Location',
        '/api/v1/merchants/' + encodeURIComponent(outcome.body.merchantId),
      );
    }
    response.setHeader('Cache-Control', 'no-store');
    return outcome.body;
  }

  @Get(':merchantId')
  @HttpCode(200)
  async getMerchantById(
    @Param('merchantId') merchantId: string,
  ): Promise<MerchantResponseDto> {
    const merchant = await this.getMerchant.execute(merchantId);
    const dto = new MerchantResponseDto();
    dto.merchantId = merchant.merchantId;
    dto.name = merchant.name;
    dto.status = merchant.status as MerchantResponseDto['status'];
    dto.createdAt = merchant.createdAt.toISOString();
    dto.activatedAt = merchant.activatedAt?.toISOString() ?? null;
    dto.wallet = merchant.wallet ?? { address: '', ready: false };
    return dto;
  }
}
