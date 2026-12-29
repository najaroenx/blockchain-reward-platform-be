import {
  ConflictException,
  Controller,
  Header,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { DataSource } from 'typeorm';
import { VerifiedToken } from '../auth/application/ports/token-verifier.port';
import { CurrentAuthContext } from '../auth/presentation/decorators/current-subject.decorator';
import { BearerAuthGuard } from '../auth/presentation/guards/bearer-auth.guard';
import { authorizePointMerchant } from './point-type-access';

class RetiredPointType {
  @ApiProperty()
  pointTypeId: string;

  @ApiProperty({ enum: ['RETIRED'] })
  status: 'RETIRED';

  @ApiProperty({ type: String, format: 'date-time' })
  retiredAt: Date;
}

@ApiTags('Point types')
@ApiBearerAuth()
@UseGuards(BearerAuthGuard)
@Controller('api/v1/point-types')
export class PointTypeRetireController {
  constructor(private readonly database: DataSource) {}

  @Post(':pointTypeId/retire')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Retire a live point type',
    description:
      'Stops new issuance through the platform. Existing points retain their expiry dates. Retries return the original retirement time.',
  })
  @ApiOkResponse({ type: RetiredPointType })
  @ApiUnauthorizedResponse({
    description: 'A valid bearer token is required.',
  })
  @ApiForbiddenResponse({
    description: 'An active merchant administrator session is required.',
  })
  @ApiNotFoundResponse({ description: 'Point type not found.' })
  @ApiConflictResponse({
    description: 'Pending or failed point types return POINT_TYPE_NOT_LIVE.',
    schema: {
      example: {
        error: {
          code: 'POINT_TYPE_NOT_LIVE',
          message: 'Only a live point type can be retired.',
          requestId: 'req_example',
        },
      },
    },
  })
  retire(
    @CurrentAuthContext() identity: VerifiedToken,
    @Param('pointTypeId') pointTypeId: string,
  ): Promise<RetiredPointType> {
    return this.database.transaction(async (db) => {
      const merchantId = await authorizePointMerchant(db, identity);
      const [point] = await db.query<
        { status: string; retiredAt: Date | null }[]
      >(
        `SELECT status, retired_at AS "retiredAt"
           FROM point_type WHERE merchant_id = $1 AND id = $2 FOR UPDATE`,
        [merchantId, pointTypeId],
      );
      if (!point) throw new NotFoundException();
      if (point.status === 'RETIRED') {
        return { pointTypeId, status: 'RETIRED', retiredAt: point.retiredAt };
      }
      if (point.status !== 'LIVE') {
        throw new ConflictException({
          code: 'POINT_TYPE_NOT_LIVE',
          message: 'Only a live point type can be retired.',
        });
      }
      const [rows] = await db.query<[RetiredPointType[], number]>(
        `UPDATE point_type SET status = 'RETIRED', retired_at = clock_timestamp()
          WHERE merchant_id = $1 AND id = $2
          RETURNING id AS "pointTypeId", status, retired_at AS "retiredAt"`,
        [merchantId, pointTypeId],
      );
      return rows[0];
    });
  }
}
