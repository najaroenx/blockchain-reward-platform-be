import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { CreateMerchantRequestDto } from './dto/create-merchant-request.dto';
import { CreateMerchantResponseDto } from './dto/create-merchant-response.dto';
import { MerchantResponseDto } from './dto/merchant-response.dto';

/**
 * Route names/shapes only, from the FEAT-01 (Merchant Onboarding) dev pack —
 * mocked responses, no application/domain/infrastructure wiring yet. The
 * real on-chain provisioning flow (who signs `addToWhitelist` vs
 * `setApprovalForAll`, when it runs) is still an open decision; see the
 * discrepancy report in conversation before implementing it for real.
 */
@Controller('api/v1/merchants')
export class MerchantsController {
  @Post()
  @HttpCode(201)
  createMerchant(
    @Body() body: CreateMerchantRequestDto,
  ): CreateMerchantResponseDto {
    const mock = new CreateMerchantResponseDto();
    mock.merchantId = 'mch_8f2a41';
    mock.name = body.name;
    mock.status = 'PENDING';
    mock.createdAt = new Date().toISOString();
    mock.admin = { adminId: 'adm_19bd', email: body.admin.email };
    mock.wallet = { address: '0x1111111111111111111111111111111111111111' };
    mock.provisioning = { operationId: 'op_8f2a41', status: 'PENDING' };
    return mock;
  }

  @Get(':merchantId')
  getMerchant(@Param('merchantId') merchantId: string): MerchantResponseDto {
    const mock = new MerchantResponseDto();
    mock.merchantId = merchantId;
    mock.name = 'ร้านกาแฟสุขใจ';
    mock.status = 'PENDING';
    mock.createdAt = new Date().toISOString();
    mock.activatedAt = null;
    mock.wallet = {
      address: '0x1111111111111111111111111111111111111111',
      ready: false,
    };
    return mock;
  }
}
