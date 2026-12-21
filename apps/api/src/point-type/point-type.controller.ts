import { ConfigService } from '@app/config';
import {
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpException,
  NotFoundException,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { VerifiedToken } from '../auth/application/ports/token-verifier.port';
import { CurrentAuthContext } from '../auth/presentation/decorators/current-subject.decorator';
import { BearerAuthGuard } from '../auth/presentation/guards/bearer-auth.guard';
import {
  createPointTypeSchema,
  pointDecimals,
  pointSymbol,
} from './point-type.dto';
import { PointTypeService } from './point-type.service';

const idempotencyKeyHeader = 'Idempotency-Key';
const requestExample = {
  name: 'Reward Points',
  symbol: 'RWD',
  decimals: pointDecimals,
};
const requestProperties = {
  name: { type: 'string', minLength: 1, maxLength: 60 },
  symbol: { type: 'string', pattern: pointSymbol.source },
  decimals: { type: 'integer', enum: [pointDecimals] },
};

@ApiTags('Point types')
@ApiBearerAuth()
@Controller('api/v1/point-types')
export class PointTypeController {
  constructor(
    private readonly service: PointTypeService,
    private readonly config: ConfigService,
  ) {}

  @Post()
  @HttpCode(202)
  @UseGuards(BearerAuthGuard)
  @ApiOperation({ summary: 'Accept and queue a point type creation request' })
  @ApiHeader({
    name: idempotencyKeyHeader,
    required: true,
    schema: { type: 'string', minLength: 8, maxLength: 255 },
  })
  @ApiBody({
    schema: {
      type: 'object',
      additionalProperties: false,
      required: Object.keys(requestProperties),
      properties: requestProperties,
      example: requestExample,
    },
  })
  @ApiAcceptedResponse({
    description: 'Request queued. A replay returns the original response.',
    headers: {
      Location: {
        description: 'Operation status path.',
        schema: { type: 'string', example: '/v1/operations/op_example' },
      },
    },
    schema: {
      type: 'object',
      required: [
        ...Object.keys(requestProperties),
        'pointTypeId',
        'operationId',
        'status',
      ],
      properties: {
        ...requestProperties,
        pointTypeId: { type: 'string' },
        operationId: { type: 'string' },
        status: { type: 'string', enum: ['REQUESTED'] },
      },
      example: {
        ...requestExample,
        pointTypeId: 'pt_example',
        operationId: 'op_example',
        status: 'REQUESTED',
      },
    },
  })
  @ApiBadRequestResponse({ description: 'Invalid request or Idempotency-Key.' })
  @ApiUnauthorizedResponse({ description: 'A valid bearer token is required.' })
  @ApiForbiddenResponse({
    description: 'The merchant or administrator session is inactive.',
  })
  @ApiNotFoundResponse({ description: 'Point type admission is disabled.' })
  @ApiConflictResponse({
    description: 'A name, symbol or Idempotency-Key conflicts.',
  })
  @ApiUnprocessableEntityResponse({
    description: 'The merchant wallet is not ready.',
  })
  async create(
    @CurrentAuthContext() identity: VerifiedToken,
    @Res({ passthrough: true }) response: Response,
    @Headers(idempotencyKeyHeader) key: string | undefined,
    @Body() body: unknown,
  ) {
    if (!this.config.pointTypeAdmissionEnabled) throw new NotFoundException();
    if (!key) {
      throw new HttpException(
        {
          code: 'IDEMPOTENCY_KEY_REQUIRED',
          message: 'Idempotency-Key is required.',
        },
        400,
      );
    }
    if (!key.trim() || key.length < 8 || key.length > 255) {
      throw new HttpException(
        {
          code: 'IDEMPOTENCY_KEY_INVALID',
          message: 'Idempotency-Key must be 8–255 characters long.',
        },
        400,
      );
    }

    const parsed = createPointTypeSchema.safeParse(body);
    if (!parsed.success) {
      throw new HttpException(
        {
          code: 'VALIDATION_FAILED',
          message: 'Provide a valid name, symbol and decimals value of 18.',
        },
        400,
      );
    }

    const accepted = await this.service.create(identity, key, parsed.data);
    response.setHeader('Location', `/v1/operations/${accepted.operationId}`);
    response.setHeader('Cache-Control', 'no-store');
    return accepted;
  }
}
