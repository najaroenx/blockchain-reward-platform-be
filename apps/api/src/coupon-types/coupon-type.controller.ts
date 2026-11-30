import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Post,
  Query,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { CouponTypeErrorFilter } from './coupon-type-error.filter';
import {
  CouponMerchant,
  CouponMerchantGuard,
  MerchantIdentity,
} from './coupon-type.auth';
import {
  couponStatuses,
  couponStatusSchema,
  createCouponTypeSchema,
} from './coupon-type.dto';
import { CouponTypeError, validationError } from './coupon-type.error';
import { CouponTypeService } from './coupon-type.service';

const idempotencyKeyHeader = 'Idempotency-Key';

const requestExample = {
  name: 'คูปองส่วนลด 100 บาท',
  faceValue: '100000000000000000000',
  totalSupply: 500,
  startsAt: '2027-01-01T07:00:00+07:00',
  expiresAt: '2027-03-31T23:59:59+07:00',
};

@ApiTags('Coupon types')
@ApiBearerAuth()
@ApiUnauthorizedResponse({
  description: 'A valid merchant administrator access token is required.',
})
@Controller('v1/coupon-types')
@UseGuards(CouponMerchantGuard)
@UseFilters(CouponTypeErrorFilter)
export class CouponTypeController {
  constructor(private readonly service: CouponTypeService) {}

  @Post()
  @HttpCode(202)
  @ApiOperation({ summary: 'Accept and queue a coupon type for creation' })
  @ApiHeader({
    name: idempotencyKeyHeader,
    required: true,
    schema: { type: 'string', minLength: 8, maxLength: 255 },
  })
  @ApiBody({
    schema: {
      type: 'object',
      additionalProperties: false,
      required: Object.keys(requestExample),
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 120 },
        faceValue: { type: 'string', pattern: '^\\d{1,78}$' },
        totalSupply: { type: 'integer', minimum: 1, maximum: 1_000_000 },
        startsAt: {
          type: 'string',
          format: 'date-time',
          description: 'Thai time with +07:00.',
        },
        expiresAt: {
          type: 'string',
          format: 'date-time',
          description: 'Thai time with +07:00.',
        },
      },
      example: requestExample,
    },
  })
  @ApiAcceptedResponse({
    description:
      'Request queued. Use operationId to correlate the background work.',
    schema: {
      example: {
        ...requestExample,
        couponTypeId: 'ct_example',
        operationId: 'op_example',
        status: 'REQUESTED',
      },
    },
  })
  @ApiBadRequestResponse({
    description: 'Invalid request or missing Idempotency-Key.',
  })
  @ApiConflictResponse({
    description: 'Coupon name or idempotency key conflicts.',
  })
  @ApiUnprocessableEntityResponse({
    description: 'The merchant is not active.',
  })
  async create(
    @CouponMerchant() identity: MerchantIdentity,
    @Headers(idempotencyKeyHeader) key: string | undefined,
    @Body() body: unknown,
  ) {
    if (!key)
      throw new CouponTypeError(
        400,
        'IDEMPOTENCY_KEY_REQUIRED',
        'ต้องมี Idempotency-Key',
      );
    if (key.length < 8 || key.length > 255) {
      throw validationError(
        'Idempotency-Key',
        'Idempotency-Key ต้องยาว 8–255 ตัวอักษร',
      );
    }
    const parsed = createCouponTypeSchema.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw validationError(
        issue?.path.join('.') || 'body',
        issue?.message ?? 'ข้อมูลไม่ถูกต้อง',
      );
    }
    return this.service.create(identity, key, parsed.data);
  }

  @Get()
  @ApiOperation({ summary: 'List coupon types for the authenticated merchant' })
  @ApiQuery({ name: 'status', enum: [...couponStatuses], required: false })
  @ApiOkResponse({
    description: 'Coupon types and their recorded balances and chain mappings.',
    schema: {
      example: {
        couponTypes: [
          {
            ...requestExample,
            couponTypeId: 'ct_example',
            status: 'REQUESTED',
            issuedCount: 0,
            remainingSupply: 500,
            chain: null,
          },
        ],
      },
    },
  })
  async list(
    @CouponMerchant() identity: MerchantIdentity,
    @Query('status') status: unknown,
  ) {
    const parsed = couponStatusSchema.optional().safeParse(status);
    if (!parsed.success) throw validationError('status', 'status ไม่ถูกต้อง');
    return this.service.list(identity, parsed.data);
  }
}
