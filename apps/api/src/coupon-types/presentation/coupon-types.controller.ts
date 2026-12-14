import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { CouponTypeAcceptedResponseDto } from './dto/coupon-type-accepted-response.dto';
import { CreateCouponTypeRequestDto } from './dto/create-coupon-type-request.dto';
import { IssueAcceptedResponseDto } from './dto/issue-accepted-response.dto';
import { IssueRequestDto } from './dto/issue-request.dto';
import { ListCouponTypesResponseDto } from './dto/list-coupon-types-response.dto';

/**
 * Crockford base32 charset (no I, L, O, U), matching the dev pack's
 * couponCode pattern — mock values only, not a real generator.
 */
const CODE_CHARS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function mockCode(index: number): string {
  const group = (seed: number) =>
    Array.from(
      { length: 4 },
      (_, i) => CODE_CHARS[(seed + i) % CODE_CHARS.length],
    ).join('');
  return `${group(index)}-${group(index + 4)}-${group(index + 8)}`;
}

/**
 * Route names/shapes only, from the FEAT-07 (Coupon Type + Issue) dev
 * pack — mocked responses, no application/domain/infrastructure wiring
 * yet. Contract verification (the dev pack's `factory.createCouponType`
 * for creation, batched minting capped at 500 per tx for issuance) is
 * deferred to when this is actually implemented, not this scaffolding
 * pass.
 */
@Controller('api/v1/coupon-types')
export class CouponTypesController {
  @Post()
  @HttpCode(202)
  createCouponType(
    @Body() body: CreateCouponTypeRequestDto,
  ): CouponTypeAcceptedResponseDto {
    const mock = new CouponTypeAcceptedResponseDto();
    mock.couponTypeId = 'ct_19bd';
    mock.name = body.name;
    mock.faceValue = body.faceValue;
    mock.totalSupply = body.totalSupply;
    mock.status = 'REQUESTED';
    mock.expiresAt = body.expiresAt;
    mock.operationId = 'op_8f2a41';
    return mock;
  }

  @Get()
  listCouponTypes(): ListCouponTypesResponseDto {
    const mock = new ListCouponTypesResponseDto();
    mock.couponTypes = [
      {
        couponTypeId: 'ct_19bd',
        name: 'คูปองส่วนลด 100 บาท',
        faceValue: '100000000000000000000',
        totalSupply: 500,
        issuedCount: 320,
        remainingSupply: 180,
        status: 'LIVE',
        expiresAt: '2027-03-31T16:59:59Z',
        chain: {
          contractAddress: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          chainTypeId: '7',
        },
      },
    ];
    return mock;
  }

  @Post(':couponTypeId/codes')
  @HttpCode(202)
  issueCouponCodes(
    @Param('couponTypeId') couponTypeId: string,
    @Body() body: IssueRequestDto,
  ): IssueAcceptedResponseDto {
    const mock = new IssueAcceptedResponseDto();
    mock.batchId = 'ib_19bd';
    mock.couponTypeId = couponTypeId;
    mock.operationId = 'op_8f2a41';
    mock.quantity = body.quantity;
    mock.stepCount = Math.ceil(body.quantity / 500);
    mock.codes = Array.from({ length: body.quantity }, (_, i) => ({
      couponCodeId: `cc_${(i + 1).toString(16).padStart(4, '0')}`,
      code: mockCode(i),
    }));
    mock.warning = 'รหัสเหล่านี้จะไม่ถูกส่งอีก กรุณาบันทึกทันที';
    return mock;
  }
}
