import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { CreateDepositRequestDto } from './dto/create-deposit-request.dto';
import { DepositCreatedResponseDto } from './dto/deposit-created-response.dto';
import { DepositViewResponseDto } from './dto/deposit-view-response.dto';

/**
 * Route names/shapes only, from the FEAT-12 (THB Deposit & Mint) dev pack
 * — mocked responses, no application/domain/infrastructure wiring yet.
 * `getBalance` (same dev pack, same /v1/balance path as FEAT-10's) is
 * already covered by purchases/presentation/balance.controller.ts —
 * identical `BalanceView` schema in both dev packs, not duplicated here.
 */
@Controller('api/v1/deposits')
export class DepositsController {
  @Post()
  @HttpCode(201)
  createDeposit(
    @Body() body: CreateDepositRequestDto,
  ): DepositCreatedResponseDto {
    const mock = new DepositCreatedResponseDto();
    mock.depositId = 'dep_8f2a41';
    mock.amountSatang = body.amountSatang;
    mock.amountBase = (BigInt(body.amountSatang) * 10n ** 16n).toString();
    mock.status = 'PENDING_PAYMENT';
    mock.paymentUrl = 'https://pay.example.com/dep_8f2a41';
    mock.expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
    return mock;
  }

  @Get(':depositId')
  getDeposit(@Param('depositId') depositId: string): DepositViewResponseDto {
    const amountSatang = '10050';
    const mock = new DepositViewResponseDto();
    mock.depositId = depositId;
    mock.amountSatang = amountSatang;
    mock.amountBase = (BigInt(amountSatang) * 10n ** 16n).toString();
    mock.status = 'PENDING_PAYMENT';
    mock.createdAt = new Date().toISOString();
    mock.confirmedAt = null;
    mock.mintedAt = null;
    mock.mint = null;
    mock.reversal = null;
    return mock;
  }
}
