import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Res,
} from '@nestjs/common';
import { Response } from 'express';
import { GetMerchantUseCase } from '../application/get-merchant.use-case';
import { OnboardMerchantUseCase } from '../application/onboard-merchant.use-case';
import { CreateMerchantRequestDto } from './dto/create-merchant-request.dto';
import { MerchantResponseDto } from './dto/merchant-response.dto';

/**
 * FEAT-01 Merchant Onboarding — "ADMIT" step only (sequence steps 1–21 in
 * merchants/IMPLEMENTATION_PLAN.md Phase 1). The async PROVISION worker
 * steps (whitelistMerchant/setApprovalForAll on-chain, Phase 2) are not
 * built — `provisioning.status` stays PENDING until that lands.
 */
@Controller('api/v1/merchants')
export class MerchantsController {
  constructor(
    private readonly onboardMerchant: OnboardMerchantUseCase,
    private readonly getMerchant: GetMerchantUseCase,
  ) {}

  @Post()
  async createMerchant(
    @Body() body: CreateMerchantRequestDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ): Promise<Record<string, unknown>> {
    const outcome = await this.onboardMerchant.execute({
      idempotencyKey,
      name: body.name,
      admin: body.admin,
    });
    response.status(outcome.httpStatus);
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
