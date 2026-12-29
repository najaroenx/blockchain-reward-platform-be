import {
  Controller,
  Get,
  Header,
  NotFoundException,
  Param,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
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

const statuses = ['REQUESTED', 'LIVE', 'FAILED', 'RETIRED'] as const;
const configurationStatuses = [
  'NOT_DEPLOYED',
  'PENDING',
  'MISMATCH',
  'VERIFIED',
] as const;

class PointTypeView {
  @ApiProperty()
  pointTypeId: string;

  @ApiProperty()
  name: string;

  @ApiProperty()
  symbol: string;

  @ApiProperty()
  decimals: number;

  @ApiProperty({ enum: statuses })
  status: (typeof statuses)[number];

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Deployment history at GET /v1/operations/{operationId}.',
  })
  operationId: string | null;

  @ApiProperty({ type: String, nullable: true })
  contractAddress: string | null;

  @ApiProperty({
    enum: configurationStatuses,
    description:
      'PENDING means the token has deployed but configuration has not been confirmed.',
  })
  configurationStatus: (typeof configurationStatuses)[number];

  @ApiProperty({
    description:
      'Ready for issuance under the configured model. Model D uses inventory delivery and does not support mintLot.',
  })
  readyToIssue: boolean;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  retiredAt: Date | null;
}

class PointTypeList {
  @ApiProperty({ type: [PointTypeView] })
  items: PointTypeView[];
}

@ApiTags('Point types')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'A valid bearer token is required.' })
@ApiForbiddenResponse({
  description: 'An active merchant administrator session is required.',
})
@UseGuards(BearerAuthGuard)
@Controller('api/v1/point-types')
export class PointTypeQueryController {
  constructor(private readonly database: DataSource) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'List point types owned by the current merchant' })
  @ApiOkResponse({ type: PointTypeList })
  async list(
    @CurrentAuthContext() identity: VerifiedToken,
  ): Promise<PointTypeList> {
    return { items: await this.read(identity) };
  }

  @Get(':pointTypeId')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Read point type configuration and issuance readiness',
  })
  @ApiOkResponse({ type: PointTypeView })
  @ApiNotFoundResponse({ description: 'Point type not found.' })
  async detail(
    @CurrentAuthContext() identity: VerifiedToken,
    @Param('pointTypeId') pointTypeId: string,
  ): Promise<PointTypeView> {
    const [item] = await this.read(identity, pointTypeId);
    if (!item) throw new NotFoundException();
    return item;
  }

  private read(identity: VerifiedToken, pointTypeId: string | null = null) {
    return this.database.transaction(async (db) => {
      const merchantId = await authorizePointMerchant(db, identity);
      return db.query<PointTypeView[]>(
        `SELECT p.id AS "pointTypeId", p.name, p.symbol, p.decimals, p.status,
                p.retired_at AS "retiredAt", c.contract_address AS "contractAddress",
                (SELECT o.id FROM operation o
                  WHERE o.subject_id = p.id AND o.kind = 'POINT_TYPE_CREATE'
                    AND o.actor_scope = 'merchant:' || p.merchant_id
                  ORDER BY o.created_at DESC, o.id DESC LIMIT 1) AS "operationId",
                config.state AS "configurationStatus",
                (p.status = 'LIVE' AND config.state = 'VERIFIED'
                 AND c.contract_address ~ '^0x[0-9a-fA-F]{40}$'
                 AND c.contract_address <> '0x' || repeat('0', 40)
                 AND (p.business_model IN (2, 3, 4)
                      OR (p.business_model = 1 AND p.program_expire_at >= date_trunc('second', now())))) IS TRUE AS "readyToIssue"
           FROM point_type p
           LEFT JOIN point_type_chain c ON c.point_type_id = p.id
           CROSS JOIN LATERAL (
             SELECT CASE
               WHEN c.point_type_id IS NULL THEN 'NOT_DEPLOYED'
               WHEN c.configured_block IS NULL THEN 'PENDING'
               WHEN (c.business_model, c.program_start_at, c.program_expire_at, c.lot_policy)
                    IS DISTINCT FROM (p.business_model, p.program_start_at, p.program_expire_at, p.lot_policy)
                 THEN 'MISMATCH'
               ELSE 'VERIFIED'
             END AS state
           ) config
          WHERE p.merchant_id = $1 AND ($2::text IS NULL OR p.id = $2)
          ORDER BY p.created_at DESC, p.id DESC`,
        [merchantId, pointTypeId],
      );
    });
  }
}
