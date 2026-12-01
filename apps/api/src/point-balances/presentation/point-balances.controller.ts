import { Controller, Get, Query } from '@nestjs/common';
import { BalanceViewResponseDto } from './dto/balance-view-response.dto';
import { GetPointBalanceQueryDto } from './dto/get-point-balance-query.dto';

/**
 * Route name/shape only, from the FEAT-05 (Transfer Point) dev pack's
 * `getPointBalance` — mocked response, no application/domain/
 * infrastructure wiring yet. FEAT-06 (Point Balance · bucket + expiry)
 * extends this same module with expiry-forecast/expiry-notices rather
 * than duplicating this endpoint.
 */
@Controller('api/v1/point-balances')
export class PointBalancesController {
  @Get()
  getPointBalance(
    @Query() query: GetPointBalanceQueryDto,
  ): BalanceViewResponseDto {
    const mock = new BalanceViewResponseDto();
    mock.pointTypeId = query.pointTypeId;
    mock.holderKind = query.holderKind;
    mock.holderId = query.holderId;
    mock.decimals = 18;
    mock.available = '150000000000000000000';
    mock.reserved = '0';
    mock.buckets = [
      {
        amount: '100000000000000000000',
        receivedAt: '2026-09-01T03:00:00Z',
        expiresAt: '2026-12-30T00:00:00Z',
      },
      {
        amount: '50000000000000000000',
        receivedAt: '2026-10-01T09:00:00Z',
        expiresAt: '2027-01-29T00:00:00Z',
      },
    ];
    return mock;
  }
}
