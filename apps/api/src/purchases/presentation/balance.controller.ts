import { Controller, Get } from '@nestjs/common';
import { BalanceResponseDto } from './dto/balance-response.dto';

/**
 * Route name/shape only, from the FEAT-10 dev pack's `getBalance` —
 * mocked response, no application/domain/infrastructure wiring yet. The
 * dev pack describes `reserved` as an off-chain reservation that leaves
 * money in the caller's own account (like FEAT-05's point balances), but
 * for THB the real contract moves funds into the Vault immediately on
 * purchase (`Vault.lockFunds`'s `transferFrom`) — whatever "reserved"
 * means here for THB needs re-checking once this is implemented for real.
 */
@Controller('api/v1/balance')
export class BalanceController {
  @Get()
  getBalance(): BalanceResponseDto {
    const mock = new BalanceResponseDto();
    mock.asset = 'THB';
    mock.amount = '1000000000000000000000';
    mock.reserved = '400000000000000000000';
    mock.available = '600000000000000000000';
    return mock;
  }
}
