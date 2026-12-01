import { Body, Controller, Get, HttpCode, Post, Query } from '@nestjs/common';
import { BalanceViewResponseDto } from './dto/balance-view-response.dto';
import { ForecastViewResponseDto } from './dto/forecast-view-response.dto';
import { GetExpiryForecastQueryDto } from './dto/get-expiry-forecast-query.dto';
import { GetPointBalanceQueryDto } from './dto/get-point-balance-query.dto';
import { NoticeRequestDto } from './dto/notice-request.dto';
import { NoticeViewResponseDto } from './dto/notice-view-response.dto';

/**
 * Route names/shapes only, from the FEAT-05/FEAT-06 (Transfer Point /
 * Point Balance · bucket + expiry) dev packs — mocked responses, no
 * application/domain/infrastructure wiring yet. `getPointBalance` here
 * uses FEAT-06's richer shape (asOf, unexpiredTotal, freshness,
 * per-bucket expired flag), which is a superset of FEAT-05's.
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
    mock.asOf = query.asOf ?? new Date().toISOString();
    mock.available = '600';
    mock.reserved = '0';
    mock.unexpiredTotal = '600';
    mock.buckets = [
      {
        bucketId: 'bkt_soon',
        amount: '100',
        receivedAt: '2026-06-23T00:00:00Z',
        expiresAt: '2026-10-06T00:00:00Z',
        expired: false,
      },
      {
        bucketId: 'bkt_mid',
        amount: '200',
        receivedAt: '2026-08-02T00:00:00Z',
        expiresAt: '2026-10-21T00:00:00Z',
        expired: false,
      },
      {
        bucketId: 'bkt_far',
        amount: '300',
        receivedAt: '2026-09-01T00:00:00Z',
        expiresAt: '2026-12-30T00:00:00Z',
        expired: false,
      },
    ];
    mock.freshness = { asOfBlock: 1002, lagBlocks: 3, lagSeconds: 36 };
    return mock;
  }

  @Get('expiry-forecast')
  getExpiryForecast(
    @Query() query: GetExpiryForecastQueryDto,
  ): ForecastViewResponseDto {
    const mock = new ForecastViewResponseDto();
    mock.pointTypeId = query.pointTypeId;
    mock.asOf = query.asOf ?? new Date().toISOString();
    mock.horizonDays = query.horizonDays ?? 90;
    mock.totalExpiring = '300';
    mock.days = [
      { expiresOn: '2026-10-06', amount: '100' },
      { expiresOn: '2026-10-21', amount: '200' },
    ];
    return mock;
  }

  @Post('expiry-notices')
  @HttpCode(201)
  recordExpiryNotice(@Body() body: NoticeRequestDto): NoticeViewResponseDto {
    const mock = new NoticeViewResponseDto();
    mock.noticeId = 'ntc_8f2a41';
    mock.bucketId = body.bucketId;
    mock.thresholdDays = body.thresholdDays;
    mock.channel = body.channel;
    mock.notifiedAt = new Date().toISOString();
    return mock;
  }
}
