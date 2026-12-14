import { Controller, Get } from '@nestjs/common';
import { MeResponseDto } from './dto/me-response.dto';

/**
 * Route name/shape only, from the FEAT-02 dev pack's `getMe` — mocked
 * response, no application/domain/infrastructure wiring yet. Needs a
 * bearer-auth guard reading a CUSTOMER subject once implemented for real
 * (see BearerAuthGuard, currently only exercised by merchant-admin auth).
 */
@Controller('api/v1/me')
export class MeController {
  @Get()
  getMe(): MeResponseDto {
    const mock = new MeResponseDto();
    mock.customerId = 'cus_19bd';
    mock.phone = '+66812345678';
    mock.displayName = null;
    mock.customerStatus = 'PENDING_WALLET';
    mock.walletAddress = null;
    return mock;
  }
}
